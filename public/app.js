const buyBtn = document.getElementById('buyBtn');
const refreshStockBtn = document.getElementById('refreshStockBtn');
const checkoutSection = document.getElementById('checkoutSection');
const resultSection = document.getElementById('resultSection');
const statusBox = document.getElementById('status');
const productNameEl = document.getElementById('productName');
const displayPriceEl = document.getElementById('displayPrice');
const paypalMetaEl = document.getElementById('paypalMeta');
const stockInfoEl = document.getElementById('stockInfo');
const orderCodeEl = document.getElementById('orderCode');
const productTypeEl = document.getElementById('productType');
const deliveredKeyEl = document.getElementById('deliveredKey');
const copyBtn = document.getElementById('copyBtn');

let shopConfig = null;
let paypalRendered = false;
let latestStock = null;
let currentOrderId = null;
let stockRefreshInFlight = false;
const STOCK_REFRESH_INTERVAL_MS = 5000;

function setStatus(message, type = 'info') {
  statusBox.className = `status ${type}`;
  statusBox.textContent = message;
}

async function readJsonSafe(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

function loadPayPalSdk(clientId) {
  return new Promise((resolve, reject) => {
    if (window.paypal) return resolve();

    const script = document.createElement('script');
    script.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=${encodeURIComponent(
      shopConfig.product.paypalCurrency
    )}`;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Could not load the PayPal SDK.'));
    document.body.appendChild(script);
  });
}

async function fetchConfig() {
  const response = await fetch('/api/config');
  const data = await readJsonSafe(response);

  if (!response.ok || !data.ok) {
    throw new Error(data.message || `Server configuration is incomplete: ${(data.missing || []).join(', ')}`);
  }

  return data;
}

function renderStock(stock) {
  latestStock = stock;
  if (!stock) {
    stockInfoEl.textContent = 'Could not load available key count.';
    stockInfoEl.className = 'stock-line stock-unknown';
    return;
  }

  if (stock.availableKeys > 0) {
    stockInfoEl.textContent = `Available keys in stock: ${stock.availableKeys}`;
    stockInfoEl.className = 'stock-line stock-ok';
    buyBtn.disabled = false;
    return;
  }

  stockInfoEl.textContent = 'Currently out of stock.';
  stockInfoEl.className = 'stock-line stock-empty';
  buyBtn.disabled = true;
}

async function refreshStock(showStatus = false) {
  if (stockRefreshInFlight) return latestStock;
  stockRefreshInFlight = true;

  try {
    const response = await fetch('/api/stock');
    const data = await readJsonSafe(response);

    if (!response.ok || !data.success) {
      throw new Error(data.message || 'Could not check key stock.');
    }

    renderStock(data);

    if (showStatus) {
      setStatus(
        data.availableKeys > 0
          ? `${data.availableKeys} key(s) are currently available for delivery.`
          : 'Currently out of stock, so checkout is unavailable.',
        data.availableKeys > 0 ? 'success' : 'error'
      );
    }

    return data;
  } finally {
    stockRefreshInFlight = false;
  }
}

async function releaseReservedOrder() {
  if (!currentOrderId) return;

  const orderIdToRelease = currentOrderId;
  currentOrderId = null;

  try {
    const response = await fetch('/api/paypal/cancel-order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ orderID: orderIdToRelease })
    });

    const data = await readJsonSafe(response);
    if (response.ok && data?.stock) {
      renderStock(data.stock);
    }
  } catch {
    // Best effort only.
  }
}

async function initShop() {
  try {
    shopConfig = await fetchConfig();
    productNameEl.textContent = shopConfig.product.name;
    displayPriceEl.textContent = shopConfig.product.priceText;
    paypalMetaEl.textContent = `PayPal charge: ${shopConfig.product.paypalAmount} ${shopConfig.product.paypalCurrency}`;
    renderStock(shopConfig.product.stock || null);
  } catch (error) {
    setStatus(error.message, 'error');
    buyBtn.disabled = true;
    refreshStockBtn.disabled = true;
  }
}

async function renderPayPalButtons() {
  if (paypalRendered) return;

  await loadPayPalSdk(shopConfig.paypalClientId);

  window.paypal
    .Buttons({
      style: {
        layout: 'vertical',
        shape: 'rect',
        label: 'paypal'
      },
      createOrder: async () => {
        setStatus('Creating your PayPal order and reserving stock...', 'info');
        const response = await fetch('/api/paypal/create-order', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          }
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data.success) {
          if (data?.stock) renderStock(data.stock);
          throw new Error(data.message || 'Could not create the PayPal order.');
        }

        currentOrderId = data.id;
        if (data?.stock) renderStock(data.stock);
        return data.id;
      },
      onApprove: async (data) => {
        try {
          setStatus('PayPal approval received. Verifying payment...', 'info');
          const response = await fetch('/api/paypal/capture-order', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ orderID: data.orderID })
          });
          const result = await readJsonSafe(response);

          if (!response.ok || !result.success) {
            if (result?.stock) renderStock(result.stock);
            throw new Error(result.message || 'Could not deliver the key.');
          }

          currentOrderId = null;
          orderCodeEl.textContent = result.orderCode || '--';
          productTypeEl.textContent = 'GPT Plus 1 month';
          deliveredKeyEl.textContent = result.deliveredKey || 'No key received';
          resultSection.classList.remove('hidden');
          renderStock(result.stock || null);
          setStatus('PayPal payment completed successfully. Your key has been delivered on this page.', 'success');
          resultSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (error) {
          setStatus(error.message, 'error');
          await refreshStock().catch(() => null);
        }
      },
      onCancel: async () => {
        await releaseReservedOrder();
        setStatus('You canceled the payment.', 'error');
        await refreshStock().catch(() => null);
      },
      onError: async (err) => {
        await releaseReservedOrder();
        setStatus(err?.message || 'A PayPal payment error occurred.', 'error');
        await refreshStock().catch(() => null);
      }
    })
    .render('#paypal-button-container');

  paypalRendered = true;
}

buyBtn.addEventListener('click', async () => {
  try {
    const stock = await refreshStock(true);
    if (!stock?.availableKeys) {
      checkoutSection.classList.add('hidden');
      setStatus('Currently out of stock, so checkout is unavailable.', 'error');
      return;
    }

    checkoutSection.classList.remove('hidden');
    setStatus('Preparing the PayPal checkout...', 'info');
    await renderPayPalButtons();
    checkoutSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setStatus('The PayPal checkout is ready.', 'info');
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

refreshStockBtn.addEventListener('click', async () => {
  try {
    refreshStockBtn.disabled = true;
    await refreshStock(true);
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    refreshStockBtn.disabled = false;
  }
});

copyBtn.addEventListener('click', async () => {
  const value = deliveredKeyEl.textContent?.trim();
  if (!value || value === '--') return;
  await navigator.clipboard.writeText(value);
  copyBtn.textContent = 'Copied';
  setTimeout(() => {
    copyBtn.textContent = 'Copy';
  }, 1200);
});

window.addEventListener('beforeunload', () => {
  if (!currentOrderId) return;

  const payload = JSON.stringify({ orderID: currentOrderId });
  navigator.sendBeacon('/api/paypal/cancel-order', new Blob([payload], { type: 'application/json' }));
});

initShop().then(() => {
  refreshStock().catch(() => null);
  setInterval(() => {
    refreshStock().catch(() => null);
  }, STOCK_REFRESH_INTERVAL_MS);
});
