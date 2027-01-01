# Photo Gallery System

A component-based photo gallery application built as an npm workspace monorepo for **SWEG5107 — Software Component Design**.

It supports account management (including email notification unsubscribe and permanent account deletion), album creation with purpose categories (including custom purposes), photo uploads with asynchronous image processing, public and private sharing with QR codes, album following, comments, in-app/email notifications, activity reporting with PDF/Excel exports, and sandbox Premium subscription upgrades.

## Architecture

The system is decomposed into independent backend services, a Next.js web frontend, and shared workspace packages. Services communicate over HTTP (for reads and internal interfaces) and via a Redis event bus (for asynchronous side effects).

```mermaid
flowchart LR
  Web["Web App (Next.js :3000)"]
  Auth["Auth (:4010)"]
  Album["Album (:4011)"]
  Upload["Upload (:4012)"]
  Worker["Worker (:4013)"]
  Notif["Notification (:4014)"]
  Report["Report (:4015)"]
  Payment["Payment (:4016)"]

  PG[("PostgreSQL")]
  Redis[("Redis Event Bus")]
  MinIO[("MinIO / S3")]
  SMTP[("MailHog SMTP")]

  Web --> Auth & Album & Upload & Notif & Report & Payment
  Album --> Auth & Upload
  Upload --> Album
  Report --> Album & Upload
  Payment --> Auth
  Notif --> Album

  Upload -->|photo.uploaded| Redis
  Album -->|album.shared, comment.created| Redis
  Payment -->|payment.succeeded| Redis
  Worker -->|photo.processed| Redis

  Redis --> Worker
  Redis --> Notif

  Auth & Album & Upload & Worker & Notif & Report & Payment --> PG
  Upload & Worker --> MinIO
  Notif --> SMTP
```

## Components

| Service | Port | Responsibility |
| --- | --- | --- |
| **web** (`apps/web`) | `3000` | Next.js 15 / React 19 browser frontend |
| **auth** (`services/auth`) | `4010` | Registration, login, JWT auth, roles (`ADMIN`, `OWNER`, `VIEWER`), subscription tier (`FREE` / `PREMIUM`), account deletion orchestration |
| **album** (`services/album`) | `4011` | Albums, cover selection, share links, QR codes, comments, album follows, Free tier album limit |
| **upload** (`services/upload`) | `4012` | Photo uploads, file serving, photo metadata, Free tier per-album photo limit |
| **worker** (`services/worker`) | `4013` | Async image processing consumer (subscribes to `gallery.photo.uploaded`, emits `gallery.photo.processed`) |
| **notification** (`services/notification`) | `4014` | Subscribes to domain events; creates in-app notifications, sends email via console or SMTP, and stores unsubscribe preferences |
| **report** (`services/report`) | `4015` | Activity logging (views/downloads), filtered gallery reports, PDF and Excel exports |
| **payment** (`services/payment`) | `4016` | Sandbox Premium checkout via `PaymentPort` adapter (`mock` or `chapa`) |

### Shared Packages

| Package | Description |
| --- | --- |
| `@gallery/common` (`packages/common`) | Shared service bootstrap, auth middleware, logging, env config, event bus, storage & payment adapters |
| `@gallery/contracts` (`packages/contracts`) | Shared TypeScript DTOs and event channel definitions |
| `@gallery/db` (`packages/db`) | Prisma schema, generated client wrapper, and demo seed script |

### Integration Tests

- `@gallery/integration-tests` (`tests/integration`) — End-to-end API contract and integration test suite.

## Prerequisites

- **Node.js** `>= 20` and **npm**
- **Docker** & **Docker Compose** (recommended for running the full stack or infrastructure services)

## Quick Start (Docker Compose)

Start the entire stack (infrastructure, database migrations, all backend services, and the web app):

```bash
docker compose up --build
```

To also seed demo accounts and sample albums:

```bash
docker compose --profile seed run --rm seed
```

### Local Endpoints

- **Web App**: http://localhost:3000
- **MinIO S3 API**: http://localhost:9100
- **MinIO Console**: http://localhost:9101 (`minioadmin` / `minioadmin`)
- **MailHog Web UI**: http://localhost:8025
- **PostgreSQL**: `localhost:15432` (`gallery` / `gallery`)
- **Redis**: `localhost:6379`

Each backend service also exposes a health endpoint at `http://localhost:<port>/health`.

## Local Development (Without Containerizing Apps)

1. **Install dependencies and generate the Prisma client:**

   ```bash
   npm run setup
   ```

2. **Configure environment variables:**

   ```bash
   cp .env.example .env
   ```

   Adjust values in `.env` as needed. Every variable in `.env.example` has a safe default for local development.

3. **Start infrastructure services:**

   ```bash
   docker compose up -d postgres redis minio mailhog
   ```

4. **Apply database schema and seed demo data:**

   ```bash
   npm run db:push
   npm run db:seed
   ```

5. **Run services in development mode:**

   Run each service (and the web app) in its own terminal, for example:

   ```bash
   npm run dev -w @gallery/auth-service
   npm run dev -w @gallery/album-service
   npm run dev -w @gallery/upload-service
   npm run dev -w @gallery/worker-service
   npm run dev -w @gallery/notification-service
   npm run dev -w @gallery/report-service
   npm run dev -w @gallery/payment-service
   npm run dev -w @gallery/web
   ```

## Demo Accounts

Running `npm run db:seed` (or the `seed` Compose profile) creates the following synthetic accounts with password `Password123!`:

| Role | Email | Password |
| --- | --- | --- |
| `ADMIN` | `admin@gallery.local` | `Password123!` |
| `OWNER` | `meron@gallery.local` | `Password123!` |
| `VIEWER` | `viewer@gallery.local` | `Password123!` |

## Available Scripts

From the repository root:

| Script | Description |
| --- | --- |
| `npm run setup` | Install dependencies and generate Prisma client |
| `npm run typecheck` | Run TypeScript type checks across all workspaces |
| `npm test` | Run unit tests across all workspaces |
| `npm run test:integration` | Run the integration test suite |
| `npm run db:generate` | Generate Prisma client from `packages/db/prisma/schema.prisma` |
| `npm run db:push` | Push Prisma schema to the database |
| `npm run db:migrate` | Create and apply a Prisma development migration |
| `npm run db:seed` | Seed synthetic demo accounts and albums |

## Configuration Highlights

Key environment variables (see [`.env.example`](.env.example) for the full list):

- **Storage (`STORAGE_DRIVER`)**: `s3` (default, MinIO/AWS S3 compatible) or `local` (filesystem fallback at `LOCAL_STORAGE_DIR`).
- **Email (`MAIL_TRANSPORT`)**: `console` (default for local dev) or `smtp` (uses `SMTP_URL`, configured for MailHog in Docker Compose).
- **Payments (`PAYMENT_PROVIDER`)**: `mock` (default, no network required) or `chapa` (sandbox; requires `CHAPA_SECRET_KEY`). The Chapa adapter automatically selects v2 for newer `CHAPA_TEST_...` keys (or a `api.chapa.global/v2` base URL) and v1 for legacy keys. When switching to `chapa`, recreate the payment container so it receives the updated `.env`. Set `PUBLIC_WEB_URL` and `PUBLIC_PAYMENT_URL` to HTTPS public URLs for Chapa return/webhook callbacks; locally the account and checkout pages reconcile pending Chapa payments automatically.
- **Plan Limits**:
  - `FREE_ALBUM_LIMIT` (default: `10`)
  - `FREE_PHOTOS_PER_ALBUM` (default: `500`)
  - `PREMIUM_PRICE_CENTS` (default: `25000`)
  - `PREMIUM_PRICE_CURRENCY` (default: `ETB`)
- **Security**: Change `JWT_SECRET` and `INTERNAL_API_KEY` before any non-local deployment.

## Repository Layout

```text
.
├── apps/
│   └── web/                # Next.js frontend
├── docker/
│   └── Dockerfile          # Shared service image builder
├── packages/
│   ├── common/             # Shared runtime utilities & adapters
│   ├── contracts/          # Shared DTOs & event definitions
│   └── db/                 # Prisma schema & seed script
├── services/
│   ├── album/              # Album & sharing service
│   ├── auth/               # Auth & user service
│   ├── notification/       # Event-driven notification service
│   ├── payment/            # Subscription payment adapter service
│   ├── report/             # Activity log & report export service
│   ├── upload/             # Photo upload & file serving service
│   └── worker/             # Async image processing worker
├── tests/
│   └── integration/        # Integration & contract tests
├── docker-compose.yml      # Full local stack & infra
└── .env.example            # Environment variable template
```

## Group Members

| # | Name | ID | GitHub |
| --- | --- | --- | --- |
| 1 | Abenezer Yirgalem | ETS0052/15 | [@AbeniYirgalem](https://github.com/AbeniYirgalem) |
| 2 | Abenezer Daniel | ETS0059/15 | [@Abez132](https://github.com/Abez132) |
| 3 | Abraham Sisay | ETS0070/15 | [@absiso](https://github.com/absiso) |
| 4 | Aelaf Anteneh | ETS0102/15 | [@aelafabz](https://github.com/aelafabz) |
| 5 | Yordanos Bekele | ETS1368/13 | [@yordibekele45](https://github.com/yordibekele45) |

## License

This project is developed for academic purposes (SWEG5107 — Software Component Design).
