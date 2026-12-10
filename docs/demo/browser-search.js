const PDF_ASSETS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@5.4.624/';
const OCR_ASSETS = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/';
const IGNORE = new Set(('что где как какой какая какие какое когда чем чего про этот эта это из для ' +
  'покажи найди сказано написано указано говорится есть документ документа цитату ' +
  'the and for what where when which does find about document quote').split(' '));
const MAX_RESULTS = 12;

function words(text) {
  return (text.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) || [])
    .filter(word => (word.length >= 3 || /^\d+$/.test(word)) && !IGNORE.has(word));
}

function matches(a, b) {
  if (a === b) return true;
  return !/\d/.test(a + b) && a.length >= 5 && b.length >= 5 &&
    a.slice(0, Math.min(7, a.length - 1, b.length - 1)) === b.slice(0, Math.min(7, a.length - 1, b.length - 1));
}

function rank(passages, prompt) {
  const query = [...new Set(words(prompt))];
  if (!query.length) throw new Error('Укажите слова или фразу, которые нужно найти в документе.');
  const selected = passages.map(passage => {
    const text = words(passage.quote);
    const hits = query.filter(term => text.some(word => matches(term, word)));
    const phrase = query.length > 1 && text.join(' ').includes(query.join(' '));
    const score = hits.length * 3 + hits.filter(term => text.includes(term)).length + (phrase ? 4 : 0);
    return {...passage, hits, score};
  }).filter(item => item.score).sort((a, b) => b.score - a.score);
  const uncovered = new Set(query);
  const unique = new Set();
  const chosen = [];
  function add(item) {
    const key = item.page + ':' + item.quote;
    if (unique.has(key) || chosen.length >= MAX_RESULTS) return;
    chosen.push(item);
    unique.add(key);
    item.hits.forEach(term => uncovered.delete(term));
  }
  for (const item of selected) if (item.hits.some(term => uncovered.has(term))) add(item);
  for (const item of selected) {
    if (item.score >= selected[0].score / 2) add(item);
  }
  return chosen.sort((a, b) => a.page - b.page || a.boxes[0][1] - b.boxes[0][1]);
}

function pdfLines(content, viewport, pdf) {
  const lines = [];
  let items = [];
  let baseline;
  function flush() {
    if (!items.length) return;
    const text = items.map(item => item.text).join('').trim();
    const boxes = items.filter(item => item.text.trim() && item.box[2] > 0).map(item => item.box);
    if (text && boxes.length) lines.push({text, boxes});
    items = [];
  }
  for (const item of content.items) {
    if (typeof item.str !== 'string') continue;
    const [a, b, , , x, y] = pdf.Util.transform(viewport.transform, item.transform);
    const angle = Math.atan2(b, a);
    const height = Math.hypot(a, b) || item.height * viewport.scale;
    if (items.length && Math.abs(y - baseline) > Math.max(2, height * .32)) flush();
    if (!items.length) baseline = y;
    const width = item.width * viewport.scale;
    const deltaX = width * Math.cos(angle);
    const deltaY = width * Math.sin(angle);
    const riseX = height * Math.sin(angle);
    const riseY = -height * Math.cos(angle);
    const box = [x + Math.min(0, deltaX) + Math.min(0, riseX),
      y + Math.min(0, deltaY) + Math.min(0, riseY),
      Math.abs(deltaX) + Math.abs(riseX), Math.abs(deltaY) + Math.abs(riseY) + 2];
    items.push({text: item.str, box});
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

function passages(lines, page, ocr) {
  const output = [];
  let text = [];
  let boxes = [];
  function flush() {
    if (text.length) output.push({quote: text.join(' '), page, boxes, ocr});
    text = [];
    boxes = [];
  }
  for (const line of lines) {
    const top = line.boxes[0][1];
    const prev = boxes.at(-1);
    if (prev && (top <= prev[1] + 1 || top > prev[1] + prev[3] * 2.45 || text.length >= 4)) flush();
    text.push(line.text);
    boxes.push(...line.boxes);
    if (/[.!?;:]$/.test(line.text)) flush();
  }
  flush();
  return output;
}

function canvasWithSize(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width);
  canvas.height = Math.ceil(height);
  return canvas;
}

async function loadOcr() {
  if (!window.Tesseract) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = OCR_ASSETS + 'tesseract.min.js';
      script.crossOrigin = 'anonymous';
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        reject(new Error('Не удалось загрузить распознавание текста. Проверьте подключение и повторите запрос.'));
      };
      document.head.append(script);
    });
  }
  return window.Tesseract.createWorker(['rus', 'eng'], 1, {workerPath: OCR_ASSETS + 'worker.min.js'});
}

async function readOcr(canvas, worker) {
  const {data} = await worker.recognize(canvas, {}, {blocks: true});
  return (data.blocks || []).flatMap(block => block.paragraphs.flatMap(paragraph =>
    paragraph.lines.filter(line => line.text.trim()).map(line => {
      const {x0, y0, x1, y1} = line.bbox;
      return {text: line.text.trim(), boxes: [[x0, y0, x1 - x0, y1 - y0]]};
    })));
}

async function pdfCanvas(page, viewport) {
  const canvas = canvasWithSize(viewport.width, viewport.height);
  await page.render({canvas, viewport}).promise;
  return canvas;
}

async function readPdf(file, progress, ocr) {
  const pdf = await import(PDF_ASSETS + 'legacy/build/pdf.min.mjs');
  pdf.GlobalWorkerOptions.workerSrc = PDF_ASSETS + 'legacy/build/pdf.worker.min.mjs';
  const task = pdf.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    cMapUrl: PDF_ASSETS + 'cmaps/',
    standardFontDataUrl: PDF_ASSETS + 'standard_fonts/',
    wasmUrl: PDF_ASSETS + 'wasm/',
    isEvalSupported: false,
  });
  try {
    const document = await task.promise;
    if (document.numPages > 80) throw new Error('В браузере поддерживаются PDF до 80 страниц.');
    const source = new Map();
    const text = [];
    for (let number = 1; number <= document.numPages; number++) {
      progress(`Читаю страницу ${number} из ${document.numPages}…`);
      const page = await document.getPage(number);
      const size = page.getViewport({scale: 1});
      const view = page.getViewport({scale: Math.min(2.6, 1850 / Math.max(size.width, size.height))});
      const lines = pdfLines(await page.getTextContent(), view, pdf);
      if (lines.some(line => /\p{L}{2,}/u.test(line.text))) {
        text.push(...passages(lines, number, false));
      } else {
        progress(`Распознаю скан страницы ${number} из ${document.numPages}…`);
        const canvas = await pdfCanvas(page, view);
        text.push(...passages(await readOcr(canvas, await ocr()), number, true));
      }
      page.cleanup();
      source.set(number, () => pdfCanvas(page, view));
    }
    return {text, source, release: () => task.destroy()};
  } catch (error) {
    await task.destroy();
    if (error.name === 'PasswordException') throw new Error('PDF защищён паролем. Загрузите копию без пароля.');
    if (error.name === 'InvalidPDFException') throw new Error('Не удалось открыть PDF. Проверьте файл.');
    throw error;
  }
}

async function readImage(file, ocr) {
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error('Не удалось открыть изображение. Проверьте, что это PNG или JPEG.');
  }
  const scale = Math.min(1, 2200 / Math.max(image.width, image.height));
  const canvas = canvasWithSize(image.width * scale, image.height * scale);
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  const text = passages(await readOcr(canvas, await ocr()), 1, true);
  return {text, source: new Map([[1, () => canvas]])};
}

export async function extractBrowser(file, prompt, progress) {
  let source;
  let worker;
  const ocr = () => (worker ??= loadOcr());
  try {
    if (/\.pdf$/i.test(file.name)) {
      source = await readPdf(file, progress, ocr);
    } else if (/\.(png|jpe?g)$/i.test(file.name)) {
      progress('Распознаю текст на изображении…');
      source = await readImage(file, ocr);
    } else {
      throw new Error('Выберите PDF, PNG или JPEG.');
    }
    const items = rank(source.text, prompt);
    const page_previews = [];
    for (const page of new Set(items.map(item => item.page))) {
      const canvas = await source.source.get(page)();
      const context = canvas.getContext('2d');
      context.fillStyle = 'rgba(255, 206, 35, .39)';
      for (const item of items.filter(item => item.page === page)) {
        for (const [x, y, width, height] of item.boxes) context.fillRect(x, y, width, height);
      }
      page_previews.push({page, jpeg: canvas.toDataURL('image/jpeg', .84).split(',')[1]});
      canvas.width = canvas.height = 0;
    }
    return {items: items.map(item => ({quote: item.quote, page: item.page, ocr: item.ocr, verified: !item.ocr})),
      page_previews, unreadable: !source.text.length};
  } finally {
    await source?.release?.();
    if (worker) await worker.then(instance => instance.terminate(), () => {});
  }
}
