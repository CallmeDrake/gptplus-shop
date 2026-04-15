require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PRODUCT_NAME = 'GPT Plus 1 month';
const STOCK_UNIT_VND = 32000;
const RESERVATION_TTL_MS = Number(process.env.RESERVATION_TTL_MS || 5 * 60 * 1000);

const CONFIG = {
  paypalClientId: process.env.PAYPAL_CLIENT_ID || '',
  paypalClientSecret: process.env.PAYPAL_CLIENT_SECRET || '',
  paypalBaseUrl: process.env.PAYPAL_BASE_URL || 'https://api-m.sandbox.paypal.com',
  paypalCurrency: process.env.PAYPAL_CURRENCY || 'USD',
  paypalAmount: process.env.PAYPAL_AMOUNT || '3.75',
  productId: process.env.PRODUCT_ID || '69c7dc16061632da681c7942',
  productQuantity: Number(process.env.PRODUCT_QUANTITY || 1),
  displayPrice: process.env.DISPLAY_PRICE || '3.75 USD',
  canbosoApiKey: process.env.CANBOSO_API_KEY || '',
  canbosoPurchaseUrl:
    process.env.CANBOSO_PURCHASE_URL || 'https://canboso.com/api/telegram-buyer/purchase',
  canbosoBalanceUrl:
    process.env.CANBOSO_BALANCE_URL || 'https://canboso.com/api/telegram-buyer/balance'
};

const fulfilledOrders = new Set();
const createdOrders = new Map();
let inventoryLock = Promise.resolve();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function assertEnv() {
  const missing = [];
  if (!CONFIG.paypalClientId) missing.push('PAYPAL_CLIENT_ID');
  if (!CONFIG.paypalClientSecret) missing.push('PAYPAL_CLIENT_SECRET');
  if (!CONFIG.canbosoApiKey) missing.push('CANBOSO_API_KEY');
  return missing;
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return {};

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid response from an external server: ${text.slice(0, 200)}`);
  }
}

function withInventoryLock(task) {
  const run = inventoryLock.then(task, task);
  inventoryLock = run.catch(() => {});
  return run;
}

function cleanupExpiredOrders() {
  const now = Date.now();

  for (const [orderId, order] of createdOrders.entries()) {
    if (!order?.expiresAt) continue;
    if (new Date(order.expiresAt).getTime() <= now) {
      createdOrders.delete(orderId);
    }
  }
}

function getReservedKeyCount() {
  cleanupExpiredOrders();

  let reservedKeys = 0;
  for (const order of createdOrders.values()) {
    reservedKeys += Number(order?.reservedQuantity || 0);
  }

  return reservedKeys;
}

function mapStockFromBalance(data) {
  const rawBalance = Number(data?.balance ?? data?.balanceVnd ?? 0);
  const rawAvailableKeys = Math.max(0, Math.floor(rawBalance / STOCK_UNIT_VND));
  const reservedKeys = getReservedKeyCount();
  const availableKeys = Math.max(0, rawAvailableKeys - reservedKeys);

  return {
    success: Boolean(data?.success),
    walletCurrency: data?.walletCurrency || 'VND',
    balance: rawBalance,
    balanceText: data?.balanceText || `${rawBalance} ₫`,
    rawAvailableKeys,
    reservedKeys,
    availableKeys,
    updatedAt: data?.updatedAt || null,
    requester: data?.requester || null,
    reservationTtlSeconds: Math.floor(RESERVATION_TTL_MS / 1000)
  };
}

async function fetchCanBoSoStock() {
  const url = new URL(CONFIG.canbosoBalanceUrl);
  url.searchParams.set('key', CONFIG.canbosoApiKey);

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    }
  });

  const data = await parseJsonSafe(response);
  if (!response.ok || !data?.success) {
    throw new Error(data?.message || data?.error || 'Could not fetch stock data from CanBoSo.');
  }

  return mapStockFromBalance(data);
}

async function getPayPalAccessToken() {
  const credentials = Buffer.from(
    `${CONFIG.paypalClientId}:${CONFIG.paypalClientSecret}`
  ).toString('base64');

  const response = await fetch(`${CONFIG.paypalBaseUrl}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });

  const data = await parseJsonSafe(response);
  if (!response.ok || !data.access_token) {
    throw new Error(data.error_description || 'Could not get a PayPal access token.');
  }

  return data.access_token;
}

function buildPayPalOrderBody() {
  return {
    intent: 'CAPTURE',
    purchase_units: [
      {
        reference_id: CONFIG.productId,
        description: PRODUCT_NAME,
        custom_id: CONFIG.productId,
        amount: {
          currency_code: CONFIG.paypalCurrency,
          value: CONFIG.paypalAmount
        }
      }
    ]
  };
}

async function createPayPalOrder() {
  const accessToken = await getPayPalAccessToken();
  const response = await fetch(`${CONFIG.paypalBaseUrl}/v2/checkout/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify(buildPayPalOrderBody())
  });

  const data = await parseJsonSafe(response);
  if (!response.ok || !data?.id) {
    throw new Error(data?.message || 'Could not create the PayPal order.');
  }

  return data;
}

async function capturePayPalOrder(orderId) {
  const accessToken = await getPayPalAccessToken();
  const response = await fetch(`${CONFIG.paypalBaseUrl}/v2/checkout/orders/${orderId}/capture`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    }
  });

  const data = await parseJsonSafe(response);
  if (!response.ok) {
    throw new Error(data?.message || 'Could not capture the PayPal payment.');
  }

  return data;
}

function extractCaptureInfo(paypalCapture) {
  const purchaseUnit = paypalCapture?.purchase_units?.[0];
  const capture = purchaseUnit?.payments?.captures?.[0];

  return {
    paypalOrderId: paypalCapture?.id || null,
    paypalStatus: paypalCapture?.status || null,
    captureStatus: capture?.status || null,
    captureId: capture?.id || null,
    amountValue: capture?.amount?.value || purchaseUnit?.amount?.value || null,
    amountCurrency:
      capture?.amount?.currency_code || purchaseUnit?.amount?.currency_code || null,
    customId: purchaseUnit?.custom_id || null,
    referenceId: purchaseUnit?.reference_id || null,
    description: purchaseUnit?.description || null,
    payerName: paypalCapture?.payer?.name?.given_name || null,
    payerEmail: paypalCapture?.payer?.email_address || null
  };
}

function verifyCaptureIntegrity(captureInfo, createdOrder) {
  return (
    captureInfo.captureStatus === 'COMPLETED' &&
    captureInfo.amountCurrency === CONFIG.paypalCurrency &&
    Number(captureInfo.amountValue) === Number(CONFIG.paypalAmount) &&
    captureInfo.customId === CONFIG.productId &&
    captureInfo.referenceId === CONFIG.productId &&
    captureInfo.description === PRODUCT_NAME &&
    createdOrder?.productId === CONFIG.productId &&
    createdOrder?.amount === CONFIG.paypalAmount &&
    createdOrder?.currency === CONFIG.paypalCurrency
  );
}

async function purchaseFromCanBoSo() {
  const response = await fetch(CONFIG.canbosoPurchaseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      key: CONFIG.canbosoApiKey,
      product_id: CONFIG.productId,
      quantity: CONFIG.productQuantity
    })
  });

  const data = await parseJsonSafe(response);
  if (!response.ok || !data?.success) {
    throw new Error(data?.message || data?.error || 'The purchase API request failed.');
  }

  return data;
}

app.get('/api/config', async (_req, res) => {
  try {
    const missing = assertEnv();
    const stock = missing.length
      ? null
      : await withInventoryLock(async () => fetchCanBoSoStock());

    res.json({
      ok: missing.length === 0,
      missing,
      product: {
        name: PRODUCT_NAME,
        priceText: CONFIG.displayPrice,
        quantity: CONFIG.productQuantity,
        paypalCurrency: CONFIG.paypalCurrency,
        paypalAmount: CONFIG.paypalAmount,
        stock
      },
      paypalClientId: CONFIG.paypalClientId
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error.message || 'Could not load the shop configuration.'
    });
  }
});

app.get('/api/stock', async (_req, res) => {
  try {
    const missing = assertEnv();
    if (missing.length) {
      return res.status(500).json({
        success: false,
        message: `Missing environment variables: ${missing.join(', ')}`
      });
    }

    const stock = await withInventoryLock(async () => fetchCanBoSoStock());
    return res.json({
      success: true,
      ...stock
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Could not check stock.'
    });
  }
});

app.post('/api/paypal/create-order', async (_req, res) => {
  try {
    const missing = assertEnv();
    if (missing.length) {
      return res.status(500).json({
        success: false,
        message: `Missing environment variables: ${missing.join(', ')}`
      });
    }

    const result = await withInventoryLock(async () => {
      const stock = await fetchCanBoSoStock();
      if (stock.availableKeys < CONFIG.productQuantity) {
        return {
          status: 409,
          body: {
            success: false,
            message: 'This product is out of stock. Please come back later.',
            stock
          }
        };
      }

      const order = await createPayPalOrder();
      const expiresAt = new Date(Date.now() + RESERVATION_TTL_MS).toISOString();

      createdOrders.set(order.id, {
        productId: CONFIG.productId,
        amount: CONFIG.paypalAmount,
        currency: CONFIG.paypalCurrency,
        createdAt: new Date().toISOString(),
        expiresAt,
        reservedQuantity: CONFIG.productQuantity
      });

      const updatedStock = await fetchCanBoSoStock();

      return {
        status: 200,
        body: {
          success: true,
          id: order.id,
          reservationExpiresAt: expiresAt,
          stock: updatedStock
        }
      };
    });

    return res.status(result.status).json(result.body);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Could not create the PayPal order.'
    });
  }
});

app.post('/api/paypal/cancel-order', async (req, res) => {
  try {
    const { orderID } = req.body || {};
    if (!orderID) {
      return res.status(400).json({
        success: false,
        message: 'Missing orderID.'
      });
    }

    const result = await withInventoryLock(async () => {
      if (fulfilledOrders.has(orderID)) {
        return {
          status: 409,
          body: {
            success: false,
            message: 'This order has already been completed.'
          }
        };
      }

      const existed = createdOrders.delete(orderID);
      const stock = await fetchCanBoSoStock().catch(() => null);

      return {
        status: 200,
        body: {
          success: true,
          released: existed,
          stock
        }
      };
    });

    return res.status(result.status).json(result.body);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Could not cancel the reserved order.'
    });
  }
});

app.post('/api/paypal/capture-order', async (req, res) => {
  try {
    const { orderID } = req.body || {};
    if (!orderID) {
      return res.status(400).json({
        success: false,
        message: 'Missing orderID.'
      });
    }

    const result = await withInventoryLock(async () => {
      if (fulfilledOrders.has(orderID)) {
        return {
          status: 409,
          body: {
            success: false,
            message: 'This order has already been processed.'
          }
        };
      }

      const createdOrder = createdOrders.get(orderID);
      if (!createdOrder) {
        return {
          status: 400,
          body: {
            success: false,
            message: 'This PayPal order was not created by your website or the reservation expired.'
          }
        };
      }

      const currentStock = await fetchCanBoSoStock();
      if (currentStock.rawAvailableKeys < getReservedKeyCount()) {
        createdOrders.delete(orderID);
        const refreshedStock = await fetchCanBoSoStock().catch(() => null);
        return {
          status: 409,
          body: {
            success: false,
            message: 'The product is no longer available. Your reserved key could not be guaranteed anymore.',
            stock: refreshedStock
          }
        };
      }

      const paypalCapture = await capturePayPalOrder(orderID);
      const captureInfo = extractCaptureInfo(paypalCapture);

      if (!verifyCaptureIntegrity(captureInfo, createdOrder)) {
        createdOrders.delete(orderID);
        const refreshedStock = await fetchCanBoSoStock().catch(() => null);
        return {
          status: 400,
          body: {
            success: false,
            message: 'The PayPal payment is invalid or does not match the product or amount.',
            stock: refreshedStock
          }
        };
      }

      const purchase = await purchaseFromCanBoSo();
      fulfilledOrders.add(orderID);
      createdOrders.delete(orderID);

      const delivered = purchase.deliveredAccounts?.[0] || null;
      const refreshedStock = await fetchCanBoSoStock().catch(() => null);

      return {
        status: 200,
        body: {
          success: true,
          message: 'PayPal payment confirmed and key delivered.',
          orderCode: purchase.orderCode,
          productType: PRODUCT_NAME,
          quantity: purchase.quantity,
          amountText: purchase.amountText,
          deliveredKey: delivered?.user || null,
          deliveredAccount: delivered,
          stock: refreshedStock
        }
      };
    });

    return res.status(result.status).json(result.body);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'An error occurred while capturing the payment and delivering the key.'
    });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on 0.0.0.0:${PORT}`);
});
