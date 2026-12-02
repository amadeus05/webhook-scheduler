# Руководство по использованию `schedule-ms`

## 1. Подключение нового проекта (CLI)

Перед тем как клиент сможет ставить задачи, проект нужно создать через CLI (на сервере или локально с тем же `DATABASE_URL` и `WEBHOOK_SECRET_ENCRYPTION_KEY`):

```bash
# Создать проект (API-ключ и секрет подписи показываются ОДИН раз)
npm run cli -- create-project \
  --name steply \
  --callback-url https://steply.example.com/webhooks \
  --types steply.timer,steply.reminder

# Отключить проект
npm run cli -- disable-project --name steply

# Перевыпустить API-ключ
npm run cli -- rotate-key --name steply
```

---

## 2. Авторизация

Все клиентские запросы к `/jobs` требуют заголовок:

```http
Authorization: Bearer <api_key>
```

- Отсутствующий, неверный или отключённый ключ → `401 Unauthorized`.
- Запрос чужой задачи по ID → `404 Not Found`.

---

## 3. HTTP API

### `POST /jobs` — Поставить задачу

Создаёт отложенную задачу на отправку вебхука.

**Запрос:**
```http
POST /jobs
Authorization: Bearer sk_...
Content-Type: application/json
```
```json
{
  "type": "steply.timer",
  "run_at": "2026-12-01T10:00:00Z",
  "payload": {
    "timer_id": "t_123"
  },
  "idempotency_key": "steply.timer:t_123"
}
```

**Поля:**
- `type` *(string, обязательное)* — тип задачи; должен входить в список `allowed_types` проекта.
- `run_at` *(string, обязательное)* — время запуска в формате RFC 3339 с часовым поясом (`Z` или `±HH:MM`, например `2026-12-01T12:00:00+02:00`). В ответе возвращается в UTC.
- `payload` *(object, обязательное)* — JSON-объект размером до **16 КиБ**.
- `idempotency_key` *(string, обязательное)* — уникальный ключ идемпотентности в рамках проекта.

**Ответы:**
- `201 Created` — задача создана.
- `200 OK` — повторный запрос с тем же `idempotency_key` и теми же данными (возвращает существующую задачу).
- `409 Conflict` — тот же `idempotency_key`, но с изменёнными данными (`type`, `run_at` или `payload`).
- `400 Bad Request` — невалидный формат, запрещённый `type` или превышен размер `payload`.
- `429 Too Many Requests` — превышен лимит частоты запросов или лимит ожидающих задач проекта.

---

### `GET /jobs/:id` — Получить статус задачи

**Запрос:**
```http
GET /jobs/550e8400-e29b-41d4-a716-446655440000
Authorization: Bearer sk_...
```

**Ответ (`200 OK`):**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "project_id": "...",
  "type": "steply.timer",
  "payload": { "timer_id": "t_123" },
  "idempotency_key": "steply.timer:t_123",
  "run_at": "2026-12-01T10:00:00.000Z",
  "next_attempt_at": "2026-12-01T10:00:00.000Z",
  "status": "pending",
  "attempt_count": 0,
  "max_attempts": 5,
  "created_at": "2026-11-26T16:00:00.000Z",
  "finished_at": null
}
```

Статусы задачи: `pending`, `running`, `delivered`, `failed`, `cancelled`.

---

### `DELETE /jobs/:id` — Отменить задачу

**Запрос:**
```http
DELETE /jobs/550e8400-e29b-41d4-a716-446655440000
Authorization: Bearer sk_...
```

**Ответы:**
- `204 No Content` — задача в статусе `pending` отменена (повторная отмена `cancelled` также возвращает `204`).
- `409 Conflict` — задача уже выполняется (`running`) или завершена (`delivered` / `failed`).
- `404 Not Found` — задача не найдена или принадлежит другому проекту.

---

### Служебные маршруты

- `GET /health` → `200 OK` `{ "status": "ok" }` (для healthcheck Render и UptimeRobot).
- `GET /uptime` → `200 OK` `{ "startedAt": "...", "uptimeSeconds": 123 }`.
- `POST /internal/wake` (заголовок `Authorization: Bearer <INTERNAL_WAKE_KEY>`) → будит воркер доставки и возвращает `{ "woken": true, "next_check_at": "..." }`.

---

## 4. Приём вебхука и проверка подписи (на стороне клиента)

Когда наступает время `run_at`, сервис отправляет `POST` на `callback_url` проекта:

**Заголовки:**
- `Content-Type: application/json`
- `X-Webhook-Timestamp: 1796119200` (Unix-время в секундах)
- `X-Webhook-Signature: v1=<hex>`

**Тело запроса:**
```json
{
  "job_id": "550e8400-e29b-41d4-a716-446655440000",
  "type": "steply.timer",
  "run_at": "2026-12-01T10:00:00.000Z",
  "payload": { "timer_id": "t_123" }
}
```

**Как проверять на клиенте:**
1. Проверить, что `|now - X-Webhook-Timestamp| <= 300` секунд (защита от replay-атак).
2. Вычислить `HMAC-SHA256` от строки `<timestamp>.<точное_сырое_тело_запроса>` с вашим `webhook_secret` и сравнить с `X-Webhook-Signature` (`v1=<hex>`) через `crypto.timingSafeEqual`.
3. Дедуплицировать обработку по `job_id` (доставка гарантируется *at-least-once*, поэтому при сбое после отправки тот же `job_id` может прийти повторно).

Готовый пример получателя: [examples/webhook-receiver.ts](examples/webhook-receiver.ts).

---

## 5. Повторы при ошибках доставки

- Всего попыток по умолчанию: **5** (таймаут одного HTTP-запроса: **10 секунд**, редиректы отключены).
- `2xx` → задача переходит в `delivered`.
- Сетевая ошибка, таймаут, `408`, `429`, `5xx` → повтор с интервалами **5 сек → 30 сек → 2 мин → 10 мин**. После исчерпания 5 попыток → `failed`.
- Остальные HTTP-статусы (например `400`, `401`, `403`, `404`, `3xx`) → сразу `failed`.
