# Проверка с Ollama

Замеры выполнены 10 декабря 2026 года на Windows с Python 3.11.

| Проверка | Результат |
|---|---|
| Демо с Qwen3 1.7B | Три вопроса к учебному договору. API вернул подтверждённую цитату и координаты на странице для каждого запроса. На прогретой модели ответы заняли 373–513 мс. |
| A1, Qwen3 1.7B Q4_K_M | Четыре HTTP-запроса при конкурентности 1, без ошибок. p95 задержки 1,03 с. Отдельная проверка качества охватила 8 вопросов. |
| Baseline качества, Qwen3 0.6B | `hit_at_k` 95%, `quote_exact` 100%, `answer_match` 50%, `refusal_accuracy` 75%, `json_valid_rate` 100%. |

Данные проверки качества доступны в [baseline](../eval/baseline.json). [Отчёт по всей матрице](APPROACHES.md) иллюстрирует методику на тестовом бэкенде. Для сравнения движков и квантизаций нужны отдельные прогоны с соответствующими моделями.

```bash
python -m bench.run_matrix --only A1 --quick --limit 8
python scripts/run_eval.py --backend-config eval/backends/ollama-0.6b.yaml --subset smoke \
  --p1-override retrieval.dense_model=intfloat/multilingual-e5-small
```
