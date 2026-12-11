'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const formatNumber = n => Math.round(Number(n) || 0).toLocaleString('ru-RU');
// Цены в валюте показываем с копейками/центами, без округления до целого
const formatPrice = (n, currencyCode) => (Number(n) || 0).toLocaleString('ru-RU', {
  minimumFractionDigits: currencyCode === 'RUB' ? 0 : 2,
  maximumFractionDigits: 2,
});

// ---------- Связь с сервером ----------
class ApiFail extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const options = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch('/api' + path, options);
  } catch {
    throw new ApiFail(0, 'Сервер недоступен. Запустите его и откройте сайт по адресу http://localhost:8000');
  }
  let data = null;
  try { data = await response.json(); } catch { /* пустой ответ */ }
  if (!response.ok) {
    const detail = data && data.detail;
    const message = typeof detail === 'string' ? detail : (detail && detail.message) || 'Ошибка запроса';
    throw new ApiFail(response.status, message, detail && typeof detail === 'object' ? detail : null);
  }
  return data;
}

// Текущий пользователь и корзина хранятся на сервере, здесь только их копия для страницы
let currentUser = null;
let cartState = { items: [], total: 0 };
let cartLoadFailed = false; // true, если корзину не удалось загрузить с сервера

const isLoggedIn = () => Boolean(currentUser);
const askToLogin = message => document.dispatchEvent(new CustomEvent('auth:open', { detail: { message } }));
const MAX_QTY = 20;

// Для поиска «е» и «ё» считаются одной буквой, регистр не важен
const fold = text => String(text).toLowerCase().replaceAll('ё', 'е');

const updateCartBadge = () => {
  const count = cartState.items.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  const text = cartLoadFailed && !count ? '–' : String(count);
  $$('.cart-count').forEach(el => { el.textContent = text; });
};

// Изменения корзины выполняются строго по очереди: ответы применяются в том же порядке, что и запросы,
// поэтому устаревший ответ не вернёт на экран уже убранную строку.
let cartChain = Promise.resolve();
const queueCart = task => {
  const run = cartChain.then(task);
  cartChain = run.catch(() => {});
  return run;
};
const cartRequest = (path, options) => queueCart(async () => {
  cartState = await api(path, options);
  cartLoadFailed = false;
  updateCartBadge();
  return cartState;
});
// Меняет количество в строке: новое значение вычисляется в момент выполнения, когда известно актуальное
const changeCartQty = (itemId, compute) => queueCart(async () => {
  const current = cartState.items.find(item => item.id === itemId);
  if (!current) return; // строку уже убрали
  const target = compute(current.qty);
  if (target > MAX_QTY) throw new ApiFail(0, `Не больше ${MAX_QTY} шт. одного размера`);
  if (target < 0) return;
  cartState = await api('/cart/' + itemId, { method: 'PATCH', body: { qty: target } });
  cartLoadFailed = false;
  updateCartBadge();
});

async function refreshCart() {
  if (!currentUser) {
    cartState = { items: [], total: 0 };
    cartLoadFailed = false;
    updateCartBadge();
    return;
  }
  try {
    await cartRequest('/cart');
  } catch {
    // уже показанное не затираем: прежние позиции и счётчик остаются, ошибка только помечается
    cartLoadFailed = true;
    updateCartBadge();
  }
}

async function loadSession() {
  try {
    currentUser = (await api('/me')).user;
  } catch {
    currentUser = null;
  }
  await refreshCart();
}

// ---------- Каталог из базы данных ----------
const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
));

const productCard = (p, level) => `<article class="card" data-cat="${escapeHtml(p.category)}" data-price="${p.price}" data-name="${escapeHtml(p.name)}">
  <a href="product-${p.id}.html"><img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" loading="lazy"></a>
  <h${level}><a href="product-${p.id}.html">${escapeHtml(p.name)}</a></h${level}>
  <p class="muted">${escapeHtml(p.category_name)}</p>
  <p class="price" data-rub="${p.price}">${formatNumber(p.price)} ₽</p>${level === 2 ? `
  <a class="card-btn" href="product-${p.id}.html">СМОТРЕТЬ</a>` : ''}
</article>`;

async function loadProducts() {
  const catalogList = $('#catalog-list');
  const featuredList = $('#featured-list');
  if (!catalogList && !featuredList) return;
  try {
    const products = await api('/products');
    if (catalogList) catalogList.innerHTML = products.map(p => productCard(p, 2)).join('');
    if (featuredList) featuredList.innerHTML = products.filter(p => p.featured).map(p => productCard(p, 3)).join('');
  } catch (error) {
    // без сервера остаётся каталог, записанный в самой странице
    console.warn('Каталог не загружен с сервера:', error.message);
  }
}

async function hydrateProduct() {
  const addBtn = $('#add');
  if (!addBtn) return;
  try {
    const p = await api('/products/' + addBtn.dataset.id);
    $('h1').textContent = p.name;
    const category = $$('.product .muted').find(el => el.textContent.startsWith('Категория'));
    if (category) category.textContent = `Категория: ${p.category_name}`;
    const price = $('.price.big');
    price.dataset.rub = p.price;
    price.textContent = `${formatNumber(p.price)} ₽`;
    if (price.nextElementSibling && price.nextElementSibling.tagName === 'P') price.nextElementSibling.textContent = p.description;
    const specs = $('.product ul');
    if (specs) specs.innerHTML = p.specs.map(s => `<li>${escapeHtml(s)}</li>`).join('');
    addBtn.dataset.name = p.name;
    addBtn.dataset.price = p.price;
    document.title = `${p.name} — ROMANOV STORE`;
    const firstThumb = $('.gallery-thumb img');
    const mainImage = $('.gallery-main-image');
    if (p.image) {
      if (firstThumb) firstThumb.src = p.image;
      if (mainImage) mainImage.src = p.image;
    }
  } catch { /* остаются данные из страницы */ }
}

// ---------- Корзина доступна только после входа ----------
function applyAuthState() {
  const logged = isLoggedIn();
  $$('.cart-icon, .cart-link, .orders-link').forEach(el => { el.hidden = !logged; });
  [['#cart-content', '#cart-gate'], ['#orders-content', '#orders-gate']].forEach(([contentSel, gateSel]) => {
    const content = $(contentSel);
    const gate = $(gateSel);
    if (content && gate) {
      content.hidden = !logged;
      gate.hidden = logged;
    }
  });
}

function initProduct() {
  const addBtn = $('#add');
  if (!addBtn) return;
  const added = $('#added');
  let adding = false;

  const say = (text, isError = false) => {
    if (!added) return;
    added.textContent = text;
    added.classList.toggle('is-error', isError);
    added.classList.add('is-visible');
    clearTimeout(say.timer);
    say.timer = setTimeout(() => added.classList.remove('is-visible'), 3200);
  };

  addBtn.addEventListener('click', async () => {
    if (!isLoggedIn()) { askToLogin('Войдите, чтобы добавить товар в корзину.'); return; }
    if (adding) return;
    adding = true;
    addBtn.disabled = true;
    const size = $('#size')?.value || '48 (L)';
    try {
      await cartRequest('/cart', { method: 'POST', body: { product_id: Number(addBtn.dataset.id), size, qty: 1 } });
      say(`Добавлено · ${size}`);
    } catch (error) {
      if (error.status === 401) {
        currentUser = null;
        applyAuthState();
        askToLogin('Сессия закончилась. Войдите снова.');
      } else {
        say(error.message, true); // например, уже 20 шт.: счётчик не меняется, он обновляется только после успеха
      }
    } finally {
      adding = false;
      addBtn.disabled = false;
    }
  });

  // Подбор размера по обхвату: диапазон «от min до max включительно» покрывает и дробные значения
  $('#find')?.addEventListener('click', () => {
    const chest = Number($('#chest').value);
    const result = $('#size-result');
    const rows = $$('#size-table tbody tr');
    rows.forEach(r => r.classList.remove('hl'));
    const row = rows.find(r => chest >= Number(r.dataset.min) && chest < Number(r.dataset.max) + 1);
    if (!$('#chest').value) {
      result.textContent = 'Введите обхват в сантиметрах.';
    } else if (row) {
      row.classList.add('hl');
      const [ru, intl] = [...row.cells].map(c => c.textContent);
      result.textContent = `Вам подойдёт размер ${ru} (${intl}).`;
      const select = $('#size');
      select.value = `${ru} (${intl})`;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      result.textContent = 'Такого диапазона нет. Напишите нам — подскажем размер.';
    }
  });
}

function initCart() {
  const body = $('#cart-body');
  if (!body) return;
  const totalEl = $('#cart-total');
  const status = $('#checkout-status');
  const form = $('#checkout-form');
  const clearBtn = $('#clear-cart');
  const submitBtn = $('#checkout');
  const addressInput = $('#co-address');
  const phoneInput = $('#co-phone');
  const defaultNote = status ? status.textContent : '';
  let ordering = false;

  const say = (text, kind = 'muted') => {
    if (!status) return;
    status.className = kind;
    status.textContent = text;
  };
  const button = (text, label, onClick, className = 'qty-btn') => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className;
    el.textContent = text;
    el.setAttribute('aria-label', label);
    el.addEventListener('click', onClick);
    return el;
  };
  // выполняет изменение корзины, показывает ошибку, затем перерисовывает уже актуальное состояние
  const act = async task => {
    try {
      await task();
      say(defaultNote);
    } catch (error) {
      say(error.message, 'error');
    }
    render();
  };

  const render = () => {
    const items = cartState.items;
    body.innerHTML = '';
    if (!items.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'empty-cart';
      td.textContent = cartLoadFailed ? 'Не удалось загрузить корзину. Обновите страницу.' : 'Корзина пока пуста.';
      tr.append(td);
      body.append(tr);
    }
    items.forEach(item => {
      const tr = document.createElement('tr');
      const cell = (label, content) => {
        const td = document.createElement('td');
        td.dataset.label = label;
        if (content instanceof Node) td.append(content); else td.textContent = content;
        tr.append(td);
      };
      cell('Товар', item.name);
      cell('Размер', item.size);

      const qty = document.createElement('div');
      qty.className = 'qty';
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = String(MAX_QTY);
      input.value = item.qty;
      input.setAttribute('aria-label', `Количество: ${item.name}, размер ${item.size}`);
      input.addEventListener('change', () => {
        const value = Number(input.value);
        if (input.value === '' || !Number.isInteger(value) || value < 0 || value > MAX_QTY) {
          say(`Количество от 1 до ${MAX_QTY}, 0 убирает позицию из корзины`, 'error');
          input.value = item.qty;
          return;
        }
        act(() => changeCartQty(item.id, () => value));
      });
      qty.append(
        button('−', 'Уменьшить количество', () => act(() => changeCartQty(item.id, q => q - 1))),
        input,
        button('+', 'Увеличить количество', () => act(() => changeCartQty(item.id, q => q + 1))),
      );
      cell('Кол-во', qty);
      cell('Цена', `${formatNumber(item.price)} ₽`);
      cell('Сумма', `${formatNumber(item.price * item.qty)} ₽`);
      cell('', button('Убрать', `Убрать: ${item.name}`, () => act(() => cartRequest('/cart/' + item.id, { method: 'DELETE' })), 'link-btn'));
      body.append(tr);
    });
    totalEl.textContent = `${formatNumber(cartState.total)} ₽`;
    if (form) form.hidden = !items.length;
    if (cartLoadFailed) say(items.length ? 'Не удалось обновить корзину, показаны последние загруженные данные.' : 'Не удалось загрузить корзину.', 'error');
    updateCartBadge();
  };

  clearBtn?.addEventListener('click', () => act(() => cartRequest('/cart', { method: 'DELETE' })));

  // Данные для доставки: те же правила, что и на сервере
  const rules = {
    address: v => (v.trim().length >= 10 ? '' : 'Укажите адрес доставки (не короче 10 символов)'),
    phone: v => {
      const digits = v.replace(/\D/g, '');
      return /^\+?[\d\s()\-]+$/.test(v.trim()) && digits.length >= 10 && digits.length <= 15 ? '' : 'Телефон: от 10 до 15 цифр';
    },
  };
  const fieldError = (input, message) => {
    $('#' + input.id + '-err').textContent = message;
    input.setAttribute('aria-invalid', message ? 'true' : 'false');
    return !message;
  };
  addressInput?.addEventListener('blur', () => fieldError(addressInput, rules.address(addressInput.value)));
  phoneInput?.addEventListener('blur', () => fieldError(phoneInput, rules.phone(phoneInput.value)));

  form?.addEventListener('submit', async event => {
    event.preventDefault();
    if (ordering) return; // повторный щелчок, пока первый запрос ещё идёт
    const valid = [
      fieldError(addressInput, rules.address(addressInput.value)),
      fieldError(phoneInput, rules.phone(phoneInput.value)),
    ].every(Boolean);
    if (!valid) return;
    if (!cartState.items.length) { say('Добавьте товар в корзину перед оформлением.', 'error'); return; }
    ordering = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Оформляем…';
    try {
      // идёт в общей очереди: сначала дождётся незавершённых изменений корзины
      const order = await queueCart(() => api('/orders', {
        method: 'POST',
        body: { address: addressInput.value.trim(), phone: phoneInput.value.trim() },
      }));
      form.reset();
      await refreshCart();
      render();
      const link = document.createElement('a');
      link.href = 'orders.html';
      link.textContent = 'Мои заказы';
      status.className = 'success';
      status.replaceChildren(document.createTextNode(`Заказ №${order.order_id} оформлен на сумму ${formatNumber(order.total)} ₽. Смотреть: `), link);
    } catch (error) {
      if (error.status === 401) {
        currentUser = null;
        applyAuthState();
        askToLogin('Сессия закончилась. Войдите снова.');
      } else {
        await refreshCart();
        render();
        say(error.message, 'error');
      }
    } finally {
      ordering = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Оформить заказ';
    }
  });

  document.addEventListener('auth:changed', render);
  render();
}

// ---------- Мои заказы ----------
function initOrders() {
  const list = $('#orders-list');
  if (!list) return;
  const note = $('#orders-note');
  const names = { new: 'Новый', cancelled: 'Отменён' };

  const card = order => {
    const article = document.createElement('article');
    article.className = 'order-card';
    const head = document.createElement('div');
    head.className = 'order-head';
    const title = document.createElement('h2');
    title.textContent = `Заказ №${order.id}`;
    const badge = document.createElement('span');
    badge.className = `order-status is-${order.status}`;
    badge.textContent = names[order.status] || order.status;
    head.append(title, badge);

    const meta = document.createElement('p');
    meta.className = 'muted';
    meta.textContent = `${new Date(order.created_at).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })}`;
    const address = document.createElement('p');
    address.textContent = `Адрес: ${order.address || '—'}`;
    const phone = document.createElement('p');
    phone.textContent = `Телефон: ${order.phone || '—'}`;

    const items = document.createElement('ul');
    items.className = 'order-items';
    order.items.forEach(item => {
      const li = document.createElement('li');
      li.textContent = `${item.name} · размер ${item.size} · ${item.qty} шт. × ${formatNumber(item.price)} ₽`;
      items.append(li);
    });
    const total = document.createElement('p');
    total.className = 'order-total';
    total.textContent = `Сумма: ${formatNumber(order.total)} ₽`;
    article.append(head, meta, address, phone, items, total);

    if (order.status === 'new') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn ghost';
      cancel.textContent = 'Отменить заказ';
      cancel.addEventListener('click', async () => {
        if (!window.confirm(`Отменить заказ №${order.id}?`)) return;
        cancel.disabled = true;
        try {
          const updated = await api(`/orders/${order.id}/cancel`, { method: 'POST' });
          article.replaceWith(card(updated));
          note.textContent = '';
        } catch (error) {
          cancel.disabled = false;
          note.textContent = error.message;
        }
      });
      article.append(cancel);
    }
    return article;
  };

  const load = async () => {
    list.replaceChildren();
    if (!isLoggedIn()) return;
    note.textContent = 'Загрузка…';
    try {
      const orders = await api('/orders');
      note.textContent = orders.length ? '' : 'Заказов пока нет.';
      orders.forEach(order => list.append(card(order)));
    } catch (error) {
      note.textContent = `Не удалось загрузить заказы: ${error.message}`;
    }
  };

  $('#orders-login')?.addEventListener('click', () => askToLogin('Войдите, чтобы увидеть свои заказы.'));
  document.addEventListener('auth:changed', load);
  load();
}

function initCatalog() {
  const list = $('#catalog-list');
  if (!list) return;

  const cards = [...list.children];
  const rates = { RUB: 1, USD: 0, EUR: 0 };
  const symbols = { RUB: '₽', USD: '$', EUR: '€' };
  const search = $('#catalog-search');
  const sort = $('#catalog-sort');
  const currency = $('#currency-select');
  const currencyStatus = $('#currency-status');
  let activeCategory = '';

  const apply = () => {
    const query = fold((search?.value || '').trim());
    const sortValue = sort?.value || '';

    const sorters = {
      asc: (a, b) => Number(a.dataset.price) - Number(b.dataset.price),
      desc: (a, b) => Number(b.dataset.price) - Number(a.dataset.price),
      name: (a, b) => fold(a.dataset.name).localeCompare(fold(b.dataset.name), 'ru'),
      '': (a, b) => cards.indexOf(a) - cards.indexOf(b)
    };

    let shown = 0;

    cards.forEach(card => {
      const matchesCategory = !activeCategory || card.dataset.cat === activeCategory;
      const matchesSearch = !query || fold(card.dataset.name).includes(query);
      card.hidden = !(matchesCategory && matchesSearch);

      if (!card.hidden) {
        shown++;
      }
    });

    [...cards]
      .sort(sorters[sortValue] || sorters[''])
      .forEach(card => list.append(card));

    const count = $('#count');
    if (count) {
      count.textContent = shown
        ? `Показано товаров: ${shown}`
        : 'Ничего не найдено';
    }
  };

  const showPrices = currencyCode => {
    const rate = rates[currencyCode];

    if (!rate) {
      return;
    }

    $$('.price[data-rub]').forEach(el => {
      const rub = Number(el.dataset.rub);
      el.textContent = `${formatPrice(rub * rate, currencyCode)} ${symbols[currencyCode]}`;
    });
  };

  const loadCurrencyRates = async () => {
    if (currencyStatus) {
      currencyStatus.textContent = 'Загрузка курсов ЦБ РФ…';
    }

    try {
      const response = await fetch('https://www.cbr-xml-daily.ru/daily_json.js', {
        cache: 'no-store'
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      rates.USD = Number(data.Valute.USD.Nominal) / Number(data.Valute.USD.Value);
      rates.EUR = Number(data.Valute.EUR.Nominal) / Number(data.Valute.EUR.Value);

      showPrices(currency?.value || 'RUB');

      if (currencyStatus) {
        const date = data.Date
          ? new Date(data.Date).toLocaleDateString('ru-RU')
          : 'сегодня';

        currencyStatus.textContent = `Курсы ЦБ РФ · ${date}`;
      }
    } catch (error) {
      console.warn('Не удалось получить курсы валют:', error);

      if (currencyStatus) {
        currencyStatus.textContent = 'Курсы валют временно недоступны';
      }
    }
  };

  $$('.category-link').forEach(button => {
    button.addEventListener('click', () => {
      activeCategory = button.dataset.category || '';

      $$('.category-link').forEach(item => {
        item.classList.toggle('is-active', item === button);
      });

      apply();
    });
  });

  search?.addEventListener('input', apply);
  sort?.addEventListener('change', apply);

  let resettingCurrency = false;
  currency?.addEventListener('change', () => {
    if (resettingCurrency) return;
    const code = currency.value;
    if (code !== 'RUB' && !rates[code]) {
      // курс ещё не пришёл или не загрузился: чужую валюту в списке не оставляем, цены остаются в рублях
      resettingCurrency = true;
      currency.value = 'RUB';
      currency.dispatchEvent(new Event('change', { bubbles: true })); // обновит подпись в выпадающем списке
      resettingCurrency = false;
      if (currencyStatus) currencyStatus.textContent = 'Курсы ЦБ РФ ещё не загружены, цены показаны в рублях';
      showPrices('RUB');
      return;
    }
    showPrices(code);
  });

  showPrices('RUB');
  apply();
  loadCurrencyRates();
}

function initFeedback() {
  const form = $('#feedback');
  if (!form) return;
  const status = $('#form-status');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!form.checkValidity()) {
      status.className = 'error';
      status.textContent = 'Проверьте заполнение формы.';
      form.reportValidity();
      return;
    }
    const { name, email, msg } = form.elements;
    try {
      await api('/feedback', { method: 'POST', body: { name: name.value, email: email.value, message: msg.value } });
      status.className = 'success';
      status.textContent = `Спасибо, ${name.value}! Сообщение сохранено.`;
      form.reset();
    } catch (error) {
      status.className = 'error';
      status.textContent = error.message;
    }
  });
}


function initProductGallery() {
  $$('[data-gallery]').forEach(gallery => {
    const main = $('.gallery-main-image', gallery);
    const mainButton = $('.gallery-main', gallery);
    const thumbs = $$('.gallery-thumb', gallery);
    if (!main || !thumbs.length) return;

    let currentIndex = 0;

    const setView = index => {
      currentIndex = (index + thumbs.length) % thumbs.length;
      const thumb = thumbs[currentIndex];
      const image = $('img', thumb);
      if (!image) return;
      main.src = image.src;
      main.alt = image.alt;
      thumbs.forEach((item, i) => item.classList.toggle('is-active', i === currentIndex));
    };

    thumbs.forEach((thumb, index) => {
      thumb.addEventListener('click', () => setView(index));
    });

    mainButton?.addEventListener('click', () => {
      const overlay = document.createElement('div');
      overlay.className = 'gallery-lightbox';
      overlay.innerHTML = `
        <button class="gallery-close" type="button" aria-label="Закрыть">×</button>
        <button class="gallery-prev" type="button" aria-label="Предыдущий ракурс">←</button>
        <img src="${main.src}" alt="${main.alt}">
        <button class="gallery-next" type="button" aria-label="Следующий ракурс">→</button>
      `;

      const lightboxImage = $('img', overlay);
      const close = () => overlay.remove();
      const updateLightbox = () => {
        lightboxImage.src = main.src;
        lightboxImage.alt = main.alt;
      };

      $('.gallery-close', overlay).addEventListener('click', close);
      $('.gallery-prev', overlay).addEventListener('click', event => {
        event.stopPropagation();
        setView(currentIndex - 1);
        updateLightbox();
      });
      $('.gallery-next', overlay).addEventListener('click', event => {
        event.stopPropagation();
        setView(currentIndex + 1);
        updateLightbox();
      });

      overlay.addEventListener('click', event => {
        if (event.target === overlay) close();
      });

      const onKey = event => {
        if (!document.body.contains(overlay)) {
          document.removeEventListener('keydown', onKey);
          return;
        }
        if (event.key === 'Escape') close();
        if (event.key === 'ArrowLeft') {
          setView(currentIndex - 1);
          updateLightbox();
        }
        if (event.key === 'ArrowRight') {
          setView(currentIndex + 1);
          updateLightbox();
        }
      };

      document.addEventListener('keydown', onKey);
      document.body.append(overlay);
    });
  });
}

// ---------- Вход и регистрация (проверка на сервере) ----------
const validators = {
  login: v => /^[A-Za-z0-9_]{3,20}$/.test(v) ? '' : 'Логин: 3–20 символов, латиница, цифры и _',
  email: v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? '' : 'Введите корректный адрес почты',
  password: v => {
    if (v !== v.trim()) return 'Пароль не должен начинаться или заканчиваться пробелом';
    if (v.length < 8) return 'Пароль не короче 8 символов';
    if (!/[a-zа-яё]/.test(v) || !/[A-ZА-ЯЁ]/.test(v) || !/\d/.test(v)) return 'Нужны строчная, заглавная буква и цифра';
    return '';
  },
};

const EYE_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 4.2-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

const authField = (id, label, type, extra = '') => {
  const toggle = type === 'password'
    ? `<button class="pass-toggle" type="button" aria-label="Показать пароль" aria-pressed="false">${EYE_ICON}</button>`
    : '';
  return `<div class="field">
    <label for="${id}">${label}</label>
    <div class="input-wrap">
      <input id="${id}" name="${id}" type="${type}" ${extra}>
      ${toggle}
    </div>
    <span class="field-error" id="${id}-err" aria-live="polite"></span>
  </div>`;
};

function buildAuthDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'auth';
  dialog.setAttribute('aria-labelledby', 'auth-title');
  dialog.innerHTML = `
    <button class="auth-close" type="button" aria-label="Закрыть">×</button>
    <h2 id="auth-title">Вход</h2>
    <div class="auth-tabs">
      <button type="button" data-view="login" class="is-active">Вход</button>
      <button type="button" data-view="register">Регистрация</button>
    </div>
    <form id="login-form" novalidate>
      ${authField('li-login', 'Логин или почта', 'text', 'autocomplete="username"')}
      ${authField('li-pass', 'Пароль', 'password', 'autocomplete="current-password"')}
      <button class="auth-link" type="button" id="forgot-link">Забыли пароль?</button>
      <p class="auth-msg" id="login-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Войти</button>
    </form>
    <form id="register-form" novalidate hidden>
      ${authField('rg-login', 'Логин', 'text', 'autocomplete="username"')}
      ${authField('rg-email', 'Почта', 'email', 'autocomplete="email"')}
      ${authField('rg-pass', 'Пароль', 'password', 'autocomplete="new-password"')}
      ${authField('rg-pass2', 'Повторите пароль', 'password', 'autocomplete="new-password"')}
      <p class="auth-msg" id="register-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Зарегистрироваться</button>
    </form>
    <form id="verify-form" novalidate hidden>
      <p class="auth-hint" id="verify-hint"></p>
      ${authField('vf-code', 'Код из письма', 'text', 'inputmode="numeric" maxlength="6" autocomplete="one-time-code"')}
      <p class="auth-msg" id="verify-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Подтвердить</button>
      <button class="auth-link" type="button" id="verify-resend">Отправить код ещё раз</button>
    </form>
    <form id="forgot-form" novalidate hidden>
      <p class="auth-hint">Укажите почту подтверждённого аккаунта: пришлём код для смены пароля.</p>
      ${authField('fg-email', 'Почта', 'email', 'autocomplete="email"')}
      <p class="auth-msg" id="forgot-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Получить код</button>
      <button class="auth-link" type="button" data-back-login>Вернуться ко входу</button>
    </form>
    <form id="reset-form" novalidate hidden>
      <p class="auth-hint" id="reset-hint"></p>
      ${authField('rs-code', 'Код из письма', 'text', 'inputmode="numeric" maxlength="6" autocomplete="one-time-code"')}
      ${authField('rs-pass', 'Новый пароль', 'password', 'autocomplete="new-password"')}
      ${authField('rs-pass2', 'Повторите пароль', 'password', 'autocomplete="new-password"')}
      <p class="auth-msg" id="reset-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Сменить пароль</button>
      <button class="auth-link" type="button" id="reset-resend">Запросить новый код</button>
      <button class="auth-link" type="button" data-back-login>Вернуться ко входу</button>
    </form>
    <div id="profile-box" hidden>
      <p id="profile-text"></p>
      <button class="auth-submit" type="button" id="logout-btn">Выйти</button>
    </div>`;
  document.body.append(dialog);
  return dialog;
}

function initAuth() {
  const openBtn = $('#login-open');
  if (!openBtn) return;
  const dialog = buildAuthDialog();
  const views = {
    login: $('#login-form', dialog),
    register: $('#register-form', dialog),
    verify: $('#verify-form', dialog),
    forgot: $('#forgot-form', dialog),
    reset: $('#reset-form', dialog),
    profile: $('#profile-box', dialog),
  };
  const titles = {
    login: 'Вход', register: 'Регистрация', verify: 'Подтверждение почты',
    forgot: 'Восстановление пароля', reset: 'Новый пароль', profile: 'Профиль',
  };
  let pendingLogin = '';  // логин того, кто ждёт подтверждения почты
  let pendingToken = '';  // токен, по которому сервер узнаёт его при повторной отправке кода
  let resetEmail = '';    // почта, для которой меняется пароль

  const refreshButton = () => {
    const name = currentUser ? currentUser.login : '';
    $('.login-label', openBtn).textContent = name || 'Войти';
    openBtn.setAttribute('aria-label', name ? `Профиль: ${name}` : 'Войти');
    applyAuthState();
  };
  const show = name => {
    Object.entries(views).forEach(([key, el]) => { el.hidden = key !== name; });
    $('.auth-tabs', dialog).hidden = !(name === 'login' || name === 'register');
    $$('.auth-tabs button', dialog).forEach(b => b.classList.toggle('is-active', b.dataset.view === name));
    $('#auth-title', dialog).textContent = titles[name];
    const first = views[name].querySelector('input:not([type=checkbox]), button');
    if (first) first.focus();
  };
  const setError = (id, message) => {
    const input = $('#' + id, dialog);
    $('#' + id + '-err', dialog).textContent = message;
    input.setAttribute('aria-invalid', message ? 'true' : 'false');
    return !message;
  };
  // пароль проверяется как есть, без обрезки пробелов; остальные поля без пробелов по краям
  const check = (id, rule) => {
    const raw = $('#' + id, dialog).value;
    return setError(id, rule(id.includes('pass') ? raw : raw.trim()));
  };
  const showMessage = (id, text, kind = '') => {
    const el = $('#' + id, dialog);
    el.className = 'auth-msg' + (kind ? ' ' + kind : '');
    el.textContent = text;
  };
  const codeHint = (info, email) => (info.demo_code
    ? `Мы отправили код на ${email}. Демо-режим: письмо не уходит, ваш код — ${info.demo_code}.`
    : `Мы отправили код на ${email}.`);
  const signIn = async user => {
    currentUser = user;
    await refreshCart();
    refreshButton();
    document.dispatchEvent(new Event('auth:changed'));
    dialog.close();
  };
  const startVerify = info => {
    pendingLogin = info.login;
    if (info.pending_token) pendingToken = info.pending_token;
    $('#verify-hint', dialog).textContent = codeHint(info, info.email);
    $('#vf-code', dialog).value = '';
    setError('vf-code', '');
    showMessage('verify-msg', '');
    show('verify');
  };
  const startReset = (info, email) => {
    resetEmail = email;
    $('#reset-hint', dialog).textContent = codeHint(info, email);
    ['rs-code', 'rs-pass', 'rs-pass2'].forEach(id => { $('#' + id, dialog).value = ''; setError(id, ''); });
    showMessage('reset-msg', '');
    show('reset');
  };

  openBtn.addEventListener('click', () => {
    if (currentUser) {
      $('#profile-text', dialog).textContent = `Вы вошли как ${currentUser.login}.`;
      show('profile');
    } else {
      showMessage('login-msg', '');
      show('login');
    }
    dialog.showModal();
  });
  document.addEventListener('auth:open', e => {
    if (isLoggedIn()) return;
    showMessage('login-msg', (e.detail && e.detail.message) || '', 'info');
    show('login');
    if (!dialog.open) dialog.showModal();
  });
  $('#cart-login')?.addEventListener('click', () => askToLogin('Войдите, чтобы открыть корзину.'));
  $('#orders-login')?.addEventListener('click', () => askToLogin('Войдите, чтобы увидеть свои заказы.'));
  $('.auth-close', dialog).addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  $$('.auth-tabs button', dialog).forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
  $$('[data-back-login]', dialog).forEach(b => b.addEventListener('click', () => { showMessage('login-msg', ''); show('login'); }));
  $('#forgot-link', dialog).addEventListener('click', () => {
    $('#fg-email', dialog).value = $('#li-login', dialog).value.includes('@') ? $('#li-login', dialog).value.trim() : '';
    showMessage('forgot-msg', '');
    show('forgot');
  });
  dialog.addEventListener('click', e => {
    const toggle = e.target.closest('.pass-toggle');
    if (!toggle) return;
    const input = $('input', toggle.parentElement);
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    toggle.innerHTML = visible ? EYE_OFF_ICON : EYE_ICON;
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.setAttribute('aria-label', visible ? 'Скрыть пароль' : 'Показать пароль');
    input.focus();
  });

  // подсказки при потере фокуса
  [['rg-login', validators.login], ['rg-email', validators.email], ['rg-pass', validators.password],
   ['rs-pass', validators.password], ['fg-email', validators.email]]
    .forEach(([id, rule]) => $('#' + id, dialog).addEventListener('blur', () => check(id, rule)));
  [['rg-pass', 'rg-pass2'], ['rs-pass', 'rs-pass2']].forEach(([first, second]) =>
    $('#' + second, dialog).addEventListener('blur', () =>
      setError(second, $('#' + second, dialog).value === $('#' + first, dialog).value ? '' : 'Пароли не совпадают')));

  // вход
  views.login.addEventListener('submit', async e => {
    e.preventDefault();
    showMessage('login-msg', '');
    const okLogin = setError('li-login', $('#li-login', dialog).value.trim() ? '' : 'Введите логин или почту');
    const okPass = setError('li-pass', $('#li-pass', dialog).value ? '' : 'Введите пароль');
    if (!okLogin || !okPass) return;
    try {
      const user = await api('/login', {
        method: 'POST',
        body: { login: $('#li-login', dialog).value.trim(), password: $('#li-pass', dialog).value },
      });
      await signIn(user);
    } catch (error) {
      if (error.data && error.data.need_verify) { startVerify(error.data); return; }
      showMessage('login-msg', error.message);
    }
  });

  // регистрация
  views.register.addEventListener('submit', async e => {
    e.preventDefault();
    showMessage('register-msg', '');
    const ok = [
      check('rg-login', validators.login),
      check('rg-email', validators.email),
      check('rg-pass', validators.password),
      setError('rg-pass2', $('#rg-pass2', dialog).value === $('#rg-pass', dialog).value ? '' : 'Пароли не совпадают'),
    ].every(Boolean);
    if (!ok) return;
    try {
      const info = await api('/register', {
        method: 'POST',
        body: {
          login: $('#rg-login', dialog).value.trim(),
          email: $('#rg-email', dialog).value.trim(),
          password: $('#rg-pass', dialog).value,
        },
      });
      startVerify(info);
    } catch (error) {
      showMessage('register-msg', error.message);
    }
  });

  // подтверждение почты
  views.verify.addEventListener('submit', async e => {
    e.preventDefault();
    const code = $('#vf-code', dialog).value.trim();
    if (!/^\d{6}$/.test(code)) { setError('vf-code', 'Введите 6 цифр'); return; }
    try {
      const user = await api('/verify', { method: 'POST', body: { login: pendingLogin, code } });
      await signIn(user);
    } catch (error) {
      setError('vf-code', error.message);
    }
  });
  $('#verify-resend', dialog).addEventListener('click', async () => {
    try {
      const info = await api('/resend', { method: 'POST', body: { login: pendingLogin, token: pendingToken } });
      if (info.login) startVerify(info);
      else showMessage('verify-msg', 'Не удалось отправить код. Войдите по логину и паролю, чтобы получить новый.');
    } catch (error) {
      showMessage('verify-msg', error.message);
    }
  });

  // восстановление пароля
  const requestResetCode = async email => {
    const info = await api('/password/forgot', { method: 'POST', body: { email } });
    startReset(info, email);
  };
  views.forgot.addEventListener('submit', async e => {
    e.preventDefault();
    showMessage('forgot-msg', '');
    if (!check('fg-email', validators.email)) return;
    try {
      await requestResetCode($('#fg-email', dialog).value.trim());
    } catch (error) {
      showMessage('forgot-msg', error.message);
    }
  });
  $('#reset-resend', dialog).addEventListener('click', async () => {
    try { await requestResetCode(resetEmail); } catch (error) { showMessage('reset-msg', error.message); }
  });
  views.reset.addEventListener('submit', async e => {
    e.preventDefault();
    showMessage('reset-msg', '');
    const code = $('#rs-code', dialog).value.trim();
    const ok = [
      setError('rs-code', /^\d{6}$/.test(code) ? '' : 'Введите 6 цифр'),
      check('rs-pass', validators.password),
      setError('rs-pass2', $('#rs-pass2', dialog).value === $('#rs-pass', dialog).value ? '' : 'Пароли не совпадают'),
    ].every(Boolean);
    if (!ok) return;
    try {
      await api('/password/reset', { method: 'POST', body: { email: resetEmail, code, password: $('#rs-pass', dialog).value } });
      $('#li-pass', dialog).value = '';
      show('login');
      showMessage('login-msg', 'Пароль изменён. Войдите с новым паролем.', 'info');
    } catch (error) {
      showMessage('reset-msg', error.message);
    }
  });

  $('#logout-btn', dialog).addEventListener('click', async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* всё равно выходим на странице */ }
    currentUser = null;
    await refreshCart();
    refreshButton();
    document.dispatchEvent(new Event('auth:changed'));
    dialog.close();
  });
  refreshButton();
}

// ---------- Выпадающие списки ----------
// Системный список открывается поверх поля, поэтому заменяем его своим:
// он раскрывается под полем, а настоящий <select> остаётся скрытым и хранит значение.
function initDropdowns() {
  $$('main select').forEach(select => {
    const wrapper = document.createElement('div');
    wrapper.className = 'dropdown';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dropdown-btn';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    if (select.getAttribute('aria-label')) button.setAttribute('aria-label', select.getAttribute('aria-label'));
    const list = document.createElement('ul');
    list.className = 'dropdown-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;

    const options = [...select.options].map(option => {
      const item = document.createElement('li');
      item.setAttribute('role', 'option');
      item.textContent = option.textContent;
      item.dataset.value = option.value;
      list.append(item);
      return item;
    });

    const render = () => {
      const current = select.options[select.selectedIndex];
      button.textContent = current ? current.textContent : '';
      options.forEach(item => item.setAttribute('aria-selected', String(item.dataset.value === select.value)));
    };
    let active = -1;
    const highlight = index => {
      active = Math.max(0, Math.min(options.length - 1, index));
      options.forEach((item, i) => item.classList.toggle('is-active', i === active));
      options[active].scrollIntoView({ block: 'nearest' });
    };
    const open = () => {
      list.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      highlight(select.selectedIndex);
    };
    const close = () => {
      list.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    };
    const choose = index => {
      select.selectedIndex = index;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      close();
      button.focus();
    };

    button.addEventListener('click', () => (list.hidden ? open() : close()));
    list.addEventListener('click', e => {
      const index = options.indexOf(e.target.closest('li'));
      if (index >= 0) choose(index);
    });
    button.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.hidden) open();
        else highlight(active + (e.key === 'ArrowDown' ? 1 : -1));
      } else if ((e.key === 'Enter' || e.key === ' ') && !list.hidden) {
        e.preventDefault();
        choose(active);
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        close();
      }
    });
    document.addEventListener('click', e => { if (!wrapper.contains(e.target)) close(); });
    select.addEventListener('change', render);

    select.before(wrapper);
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    wrapper.append(button, list, select);
    render();
  });
}

async function start() {
  await loadSession();
  await loadProducts();
  await hydrateProduct();
  initProductGallery();
  initProduct();
  initCart();
  initOrders();
  initCatalog();
  initFeedback();
  initAuth();
  applyAuthState();
  initDropdowns();
}

start();
