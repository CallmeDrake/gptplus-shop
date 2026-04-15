# PayPal + CanBoSo shop (Render-ready)

This version is prepared so you can push it to GitHub and deploy it to Render more easily.

## What was changed

- added `.gitignore` so `.env` and `node_modules` do not go to GitHub
- removed the real `.env` file from this package
- added `render.yaml` for Render Blueprint deployment
- added `GET /healthz` for Render health checks
- server now binds to `0.0.0.0` and uses `process.env.PORT`
- set Node engine to `>=20`

## Run locally

```bash
npm install
npm start
```

If PowerShell blocks npm:

```powershell
npm.cmd install
npm.cmd start
```

## Environment variables

Copy `.env.example` to `.env` for local testing only.

```env
PAYPAL_CLIENT_ID=...
PAYPAL_CLIENT_SECRET=...
PAYPAL_BASE_URL=https://api-m.sandbox.paypal.com
PAYPAL_CURRENCY=USD
PAYPAL_AMOUNT=3.75
PRODUCT_ID=69c7dc16061632da681c7942
PRODUCT_QUANTITY=1
DISPLAY_PRICE=3.75 USD
CANBOSO_API_KEY=...
CANBOSO_PURCHASE_URL=https://canboso.com/api/telegram-buyer/purchase
CANBOSO_BALANCE_URL=https://canboso.com/api/telegram-buyer/balance
RESERVATION_TTL_MS=300000
```

## Deploy to Render

### Option 1: Blueprint (recommended)

1. Push this project to GitHub.
2. In Render, choose **New +** → **Blueprint**.
3. Select your GitHub repo.
4. Render will read `render.yaml`.
5. Fill in the secret values when Render asks for them:
   - `PAYPAL_CLIENT_ID`
   - `PAYPAL_CLIENT_SECRET`
   - `CANBOSO_API_KEY`
6. Click deploy.

### Option 2: Normal Web Service

Use these values:

- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Health Check Path**: `/healthz`

Then add the same environment variables manually in Render.

## Internal endpoints

- `GET /api/config`
- `GET /api/stock`
- `POST /api/paypal/create-order`
- `POST /api/paypal/cancel-order`
- `POST /api/paypal/capture-order`
- `GET /healthz`

## Stock formula

```text
availableKeys = floor(balance / 32000) - reservedKeys
```

Example:

- `0` → `0 key`
- `32000` → `1 key`
- `64000` → `2 keys`
