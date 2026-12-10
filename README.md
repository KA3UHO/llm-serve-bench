# llm-serve-bench

Сервис инференса поверх извлекателя цитат из проекта 1: HTTP API с очередью и SSE, метрики Prometheus и дашборд Grafana, бенчмарк движков и квантизаций, quality gate в CI

**[Открыть демо](https://ka3uho.github.io/llm-serve-bench/demo/)** · [Учебный PDF](docs/demo/lease.pdf)

Выберите вопрос к договору аренды, чтобы посмотреть записанный ответ Qwen3 1.7B, точную цитату с подсветкой на странице и задержку запроса к сервису. Для своих PDF, сканов и вопросов запустите API локально и откройте [локальное демо](http://127.0.0.1:8000/demo/).

[Результаты проверки с Ollama](docs/VERIFICATION.md)

## Зачем

Модель из проекта 1 хорошо работает в ноутбуке, но чтобы ей реально пользоваться (несколько запросов одновременно, обновление модели без деградации), нужен сервис и измеримое качество. Я хотел выбрать конфигурацию инференса не «на глаз», а по данным, и сделать так, чтобы любое изменение модели или промпта автоматически проверялось на регрессию

## Архитектура

```mermaid
flowchart TD
    C[клиент] -- HTTP / SSE --> G[FastAPI gateway<br/>request_id, auth, валидация, лимиты]
    G --> Q[очередь задач + воркеры<br/>429, таймауты]
    Q --> P[pipeline проекта 1<br/>index - search - extract - resolve]
    P --> B[LLMBackend]
    B --> O[ollama]
    B --> L[llama.cpp server]
    B --> V[vLLM, GPU]
    B --> M[mock, тесты]
    G -- /metrics --> PR[Prometheus] --> GR[Grafana]
    H[bench harness] --> G
    H --> R[results csv/json] --> REP[отчёт и графики]
    CI[GitHub Actions] --> E[eval smoke] --> QG[quality gate] --> PRC[pass/fail + комментарий в PR]
```

Код сервиса в `llm_serve/` (api, core, backends, adapters), бенчмарк в `bench/`, eval и gate в `scripts/` и `eval/`, docker в `deploy/`. Почему так, а не иначе - в `DECISIONS.md`

## Быстрый старт

Нужны Python 3.11+, Tesseract с языками `rus` и `eng` и хотя бы один движок: Ollama или `llama-server`. Скрипт установки скачивает фиксированную ревизию первого проекта в `third_party/project1`.

macOS / Linux:

```bash
./setup.sh            # venv, зависимости, ollama pull, gguf; --no-gguf чтобы не трогать gguf
./run_all.sh          # полный прогон; --quick - только оси A,B,D,E,G; --mock - всё на моке
```

Windows:

```powershell
.\setup.ps1           # -NoGguf
.\run_all.ps1         # -Quick, -Mock
```

Для локального демо запустите Ollama и скачайте модель командой `ollama pull qwen3:1.7b`. В активированном Python-окружении задайте переменные и запустите API.

```bash
LLM_HOST=127.0.0.1 LLM_BACKEND=ollama LLM_BASE_URL=http://127.0.0.1:11434 \
  LLM_MODEL=qwen3:1.7b python -m llm_serve.api.main
```

```powershell
$env:LLM_HOST = '127.0.0.1'
$env:LLM_BACKEND = 'ollama'
$env:LLM_BASE_URL = 'http://127.0.0.1:11434'
$env:LLM_MODEL = 'qwen3:1.7b'
python -m llm_serve.api.main
```

Форма в `/demo/` загружает документ в этот API и выводит цитаты по мере поступления событий SSE.

`setup` в конце запускает `scripts/update_manifest.py` (sha256 gguf, digest ollama) и `doctor.py`. `doctor.py` проверяет Python, пакеты, проект 1, tesseract+rus, docker, ollama и модели, `llama-server`, gguf из `models/manifest.yaml`, nvidia-smi, ОЗУ и диск. `--json` даёт машинный вывод, код 1 только если нет обязательного

`run_all` по шагам: doctor, pytest, baseline `scripts/run_eval.py --baseline` на реальном бэкенде (ollama `qwen3:0.6b` из `eval/backends/ollama-0.6b.yaml`, если нет - сам поднимает `llama-server` с Q4_K_M на :8080), `scripts/check_gate_selftest.py`, `bench.run_matrix`, `bench.report`, `bench.check_report`. Лог в `run_all.log`, в конце список созданных файлов

Gguf-файлы: готовый на Hugging Face есть только у части моделей (поле `source` в `models/manifest.yaml`), остальные собираются из базовой модели через `convert_hf_to_gguf.py` и `llama-quantize`, см. `models/README.md`. `setup` печатает нужные команды для каждой

### Docker

```bash
cp deploy/.env.example deploy/.env      # LLM_GGUF - имя файла в deploy/models/
bash scripts/build_api_image.sh         # копирует проект 1 в deploy/.build и собирает образ api
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d
```

Gguf для llama-server кладётся в `deploy/models/`. Grafana на :3000, Prometheus на :9090, API на :8000

Mock-стек без моделей:

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.mock.yml up -d
```

На mock-стеке образ api весит 900 МБ, холодный старт до `/readyz` 200 - 2.4 с (замер в `DECISIONS.md` и `docs/grafana_check.md`)

## API

| Метод | Путь | Что делает |
|---|---|---|
| POST | `/v1/documents` | загрузка PDF/PNG/JPG, ответ 202: `doc_id`, `job_id`, индексация асинхронная |
| GET | `/v1/jobs/{job_id}` | статус: queued / running / done / failed |
| DELETE | `/v1/jobs/{job_id}` | отмена задачи |
| POST | `/v1/extract` | `{doc_id, prompt, stream}` -> цитаты; при `stream: true` SSE |
| GET | `/v1/model` | текущий бэкенд и модель |
| GET | `/healthz` | процесс жив |
| GET | `/readyz` | бэкенд отвечает |
| GET | `/metrics` | метрики Prometheus |

```bash
curl -s -F file=@doc.pdf http://localhost:8000/v1/documents
# {"doc_id":"<sha256>","job_id":"...","status":"queued","cached":false,"filename":"doc.pdf"}

curl -s http://localhost:8000/v1/jobs/<job_id>

curl -s http://localhost:8000/v1/extract -H 'Content-Type: application/json' \
  -d '{"doc_id":"<doc_id>","prompt":"Какой срок поставки?"}'
# {"results":[{"summary":"...","quote":"...","page":1,"bboxes":[...],"verified":true}],
#  "not_found":false,"request_id":"...","latency_ms":...,"ttft_ms":...,"backend":"llamacpp","model":"..."}

curl -N http://localhost:8000/v1/extract -H 'Content-Type: application/json' \
  -d '{"doc_id":"<doc_id>","prompt":"Какой срок поставки?","stream":true}'
# event: progress / event: item (по одному на цитату) / event: done, при ошибке event: error
```

События `item` приходят после того, как извлечение закончилось: проект 1 синхронный и промежуточных результатов не отдаёт

Если в окружении задан `LLM_API_KEY` и включена авторизация, нужен заголовок `X-API-Key`

Ошибки приходят в виде `{"error": {"code", "message", "request_id"}}`:

| Код | code | Когда |
|---|---|---|
| 404 | doc_not_found | нет такого doc_id |
| 409 | doc_not_ready | документ ещё индексируется |
| 413 | file_too_large | файл больше `service.max_upload_mb` |
| 415 | unsupported_type | не PDF/PNG/JPG (проверяется и расширение, и сигнатура) |
| 429 | queue_full | очередь полна, есть заголовок `Retry-After` - повторить через столько секунд |
| 499 | cancelled | задачу отменили |
| 502 | backend_error | движок вернул ошибку |
| 504 | timeout | не уложились в `queue.task_timeout_s` |

## Бенчмарк

```bash
python -m bench.run_matrix --all              # вся матрица
python -m bench.run_matrix --axes A,B,D,E,G   # обязательный минимум
python -m bench.run_matrix --quick --axes A   # быстрая проверка
python -m bench.run_matrix --mock --all       # без движков, проверка обвязки
python -m bench.report && python -m bench.check_report
```

Варианты лежат в `bench/configs/`, харнесс сам запускает нужный движок. Варианты, для которых нет движка или GPU (vLLM), пропускаются с причиной. Результаты: `bench/results/results.csv`, `levels.csv`, `capacity.json`, `param_effects.md`, отчёт `docs/APPROACHES.md`. Нагрузка через `bench/locustfile.py`, ёмкость при SLO - `bench/capacity.py`

## Quality gate

Правила в `quality_gate.yaml`, проверка `scripts/check_gate.py` сравнивает `eval/results/current.json` с `eval/baseline.json`:

- `quote_exact` и `json_valid_rate` - жёсткий минимум
- `answer_match`, `refusal_accuracy`, `hit_at_k` - FAIL, если падение больше `max_drop` и нижняя граница 95% paired bootstrap-ДИ падения больше 0, либо падение больше `hard_drop` без оглядки на ДИ
- latency p95 проверяется только с `--with-latency` (nightly)

На smoke (28 вопросов) ДИ широкий, поэтому реальные регрессии там ловит в основном `hard_drop` и минимумы, bootstrap начинает работать на полном наборе. `scripts/check_gate_selftest.py` прогоняет хороший конфиг и намеренно сломанные (refuse_all, wrong_chunks, broken_json, small_topk, broken_prompt) и пишет `bench/results/gate_check.json` и `docs/gate_selftest.md`. Этот json отчёт использует для гипотезы H6. Selftest идёт на моке, а мок не читает системный промпт, поэтому broken_prompt там не ловится и помечен отдельно - проверить его можно только на реальной модели

## CI

- `.github/workflows/ci.yml`: lint (ruff, mypy), pytest, gate selftest, eval-smoke на ollama `qwen3:0.6b` + gate
- `.github/workflows/nightly.yml`: полный eval, gate с latency, мини-бенч

Что нужно в репозитории:

- проект 1 скачивает `scripts/get_project1.sh`. Переменные `PROJECT1_REPO` и `PROJECT1_REF` позволяют выбрать другой источник
- модели кэшируются `actions/cache` (`~/.ollama/models`, `~/.cache/huggingface`), первый прогон их качает
- `eval/baseline.json` содержит эталонный прогон на том же бэкенде. Для обновления эталона используйте `run_eval.py --baseline`
- результат gate: sticky-комментарий в PR (только для PR из этого же репо) и Job Summary, файлы в артефакте `eval-smoke`

## Результаты

[Результаты проверки с Ollama](docs/VERIFICATION.md) включают базовую оценку качества и короткий бенчмарк A1. `run_all` обновляет `docs/APPROACHES.md` по результатам матрицы на целевой машине.

## Рекомендуемая конфигурация

Заполняется по результатам `bench/results/param_effects.md` и `bench/results/capacity.json` после реального прогона:

- движок и квантизация: ...
- параметры движка (ось F): ...
- число воркеров и клиентов в SLO p95: ...

Посмотреть исходные данные:

```bash
cat bench/results/param_effects.md
python -m json.tool bench/results/capacity.json
```

## Ограничения

На машине разработки не проверялось:

- реальные движки (ollama, llama.cpp, vLLM) и все числа качества и скорости на них
- vLLM и всё, что требует GPU
- образы llama.cpp, ollama, vllm в compose: проверен только `docker compose config`
- workflows на GitHub: репозитория на GitHub не было, время джобов не измерено
- скриншот Grafana с реальной нагрузкой: его делает получатель. Значения в `docs/grafana_check.md` сняты на mock-стеке
- `setup.ps1` и `run_all.ps1` на Windows не запускались

## Troubleshooting

- `doctor.py` пишет FAIL «Реальный движок»: запустите `ollama serve` и `ollama pull qwen3:1.7b`, или поставьте llama.cpp и положите `models/qwen3-1.7b-q4_k_m.gguf`
- `Проект 1 ... не импортируется`: нет `third_party/project1` или не выполнен `pip install -e third_party/project1[dense]`
- tesseract без rus: `brew install tesseract-lang` / `sudo apt install tesseract-ocr-rus`
- 429 при нагрузке: это backpressure, увеличьте `queue.max_queue` или `queue.workers` в `config.yaml`
- 504: модель не успевает, поднимите `queue.task_timeout_s` и `backend.timeout_s` или возьмите модель меньше
- llama-server в compose не стартует: проверьте, что `LLM_GGUF` в `deploy/.env` совпадает с файлом в `deploy/models/`
- метрики памяти процесса пустые на macOS: ProcessCollector работает только на Linux
- в CI «third_party/project1 отсутствует»: проверьте доступность исходного репозитория зависимости и переменные `PROJECT1_REPO` и `PROJECT1_REF`
