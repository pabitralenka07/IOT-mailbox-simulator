# 📬 IoT Mailbox Simulator

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-blue)](./package.json)
[![Real-time SSE](https://img.shields.io/badge/Realtime-Server--Sent%20Events-orange)](#api-reference)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)

A real-time **IoT Smart Mailbox Simulator** built with a **zero-dependency Node.js HTTP/SSE backend** and a responsive **dual-mode browser dashboard**. It simulates interior light-sensor callbacks to detect physical snail-mail deliveries, warn when the mailbox door is left open, and ingest live readings from external hardware (such as an ESP32/Raspberry Pi) via webhook.

---

## ✨ Key Features

- 🔌 **Dual-Mode Architecture (Online SSE + Offline Fallback)** — Automatically streams live state over Server-Sent Events (`/api/events`) when the Node.js server is running, and seamlessly falls back to an in-browser `SimulatedIOTMailbox` when opened statically or offline.
- 💡 **Light-Sensor State Machine** — Interprets numeric sensor readings using a deterministic boundary rule (`lightLevel > 0` = **OPEN**, `lightLevel <= 0` = **CLOSED**).
- ⚠️ **Left-Open Door Detection** — Triggers a non-repeating warning alert after **3 consecutive open readings** or **5,000 ms** of continuous open state, clearing automatically once the door closes.
- 🔔 **Accessible Visual & Web Audio Alerts** — Color-coded door status badges (`IDLE`, `CLOSED`, `OPEN`, `LEFT OPEN`), ARIA live regions, and synthesized Web Audio API chimes (880 Hz on open, 440 Hz on left-open warning) with cooldown and mute controls.
- 📡 **External Hardware Webhook Ingestion** — Accepts real sensor telemetry via `POST /api/readings` with optional timing-safe `x-api-key` authentication (`MAILBOX_API_KEY`).
- 💾 **Atomic JSON Persistence** — Serializes writes and uses write-then-rename (`data/mailbox-state.json`) so state, stats, and up to **500** activity log entries survive restarts without corruption.
- 🛡️ **Hardened Static File Serving** — Uses a strict allowlist for static assets (`index.html`, `styles.css`, `app.js`, `iot-mailbox.js`), 16 KB body limits, and `X-Content-Type-Options: nosniff`.

---

## 🏗️ Architecture

```mermaid
flowchart LR
    HW["📡 External IoT Sensor\n(POST /api/readings)"] -->|x-api-key + JSON| SRV["⚙️ server.js\nHTTP + SSE Server"]
    UI["🖥️ Browser Dashboard\n(index.html + app.js)"] <-->|REST Control + /api/events SSE| SRV
    SRV <--> SVC["🧠 MailboxService\n(backend/mailbox-service.js)"]
    SVC <--> STORE["💾 Atomic JSON Store\n(data/mailbox-state.json)"]
    UI -.->|Offline Fallback| SIM["🧪 SimulatedIOTMailbox\n(iot-mailbox.js)"]
```

---

## 🚀 Quick Start

### Prerequisites

- **Node.js `>= 18.0.0`** (uses built-in `node:http`, `node:fs/promises`, `node:crypto`, and `node:test` — no `npm install` required)

### 1. Clone the repository

```bash
git clone https://github.com/pabitralenka07/IOT-mailbox-simulator.git
cd IOT-mailbox-simulator
```

### 2. Start the server

```bash
# Production mode
npm start

# Development mode (auto-reloads on file changes)
npm run dev
```

Open **http://127.0.0.1:3000** in your browser. The header badge will display `Mode: Backend Connected (SSE)`.

> **💡 Offline Mode:** You can also open `index.html` directly in a browser without starting Node.js; the app automatically runs in `Mode: Offline Simulator`.

---

## ⚙️ Configuration

Configure the server with optional environment variables:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | Port the HTTP/SSE server listens on. |
| `HOST` | `127.0.0.1` | Host interface to bind to. |
| `MAILBOX_API_KEY` | `""` *(disabled)* | When set, requires a matching `x-api-key` header on `POST /api/readings` (checked with `crypto.timingSafeEqual`). |

Example with custom port and webhook API key:

```bash
PORT=8080 MAILBOX_API_KEY="my-secret-sensor-key" npm start
```

---

## 📡 API Reference

| Method | Endpoint | Description | Request Body / Headers |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Server health, uptime, and active SSE client count. | — |
| `GET` | `/api/state` | Returns the current mailbox `snapshot` (status, stats, logs). | — |
| `GET` | `/api/events` | Real-time **Server-Sent Events** stream (`snapshot`, `reading`, and 15 s `: ping` heartbeats). | — |
| `POST` | `/api/monitoring/start` | Starts polling simulator. | `{ "intervalMs": 500, "simulateLeftOpen": false }` *(interval: integer `100`–`2000` ms)* |
| `POST` | `/api/monitoring/stop` | Stops active polling simulator. | — |
| `POST` | `/api/simulation` | Toggles "door left open" simulation mode. | `{ "simulateLeftOpen": true }` |
| `POST` | `/api/reset` | Resets state, stats, and clears persisted activity logs. | — |
| `POST` | `/api/readings` | Ingests a real or external light-sensor reading (`201 Created`). | Header: `x-api-key` *(if configured)*<br>Body: `{ "lightLevel": 0.65, "source": "esp32-mailbox" }` |

### Example: Push a Sensor Reading via `curl`

```bash
curl -X POST http://127.0.0.1:3000/api/readings \
  -H "Content-Type: application/json" \
  -H "x-api-key: my-secret-sensor-key" \
  -d '{"lightLevel": 0.72, "source": "esp32-mailbox"}'
```

---

## 🧪 Testing

The project includes unit and end-to-end HTTP/SSE integration tests powered by Node's built-in test runner (`node:test`):

```bash
npm test
```

Tests in [test/backend.test.js](./test/backend.test.js) cover:
- Light-level boundary rules (`> 0` vs `<= 0`) and polling interval validation (`100`–`2000` ms)
- Door transitions, left-open streak warnings, reset behavior, and JSON persistence reloads
- Static asset allowlist enforcement, webhook `x-api-key` auth, and live SSE event broadcasts

---

## 📁 Project Structure

```text
IOT-mailbox-simulator/
├── backend/
│   ├── mailbox-service.js   # Core domain state machine, telemetry stats & event emitter
│   └── storage.js           # Serialized atomic JSON file persistence
├── test/
│   └── backend.test.js      # Unit & HTTP/SSE integration tests (node:test)
├── index.html               # Accessible dashboard markup
├── styles.css               # Responsive UI styles & status themes
├── app.js                   # Frontend controller (SSE client, offline fallback, Web Audio)
├── iot-mailbox.js           # Base IOTMailbox & SimulatedIOTMailbox sensor classes
├── server.js                # Zero-dependency Node.js HTTP/SSE server & static allowlist
└── package.json             # Project metadata & npm scripts
```

---

## 📄 License

Distributed under the **MIT License**. See [package.json](./package.json) for details.
