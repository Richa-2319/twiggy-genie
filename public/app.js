const icons = {
  sparkles: '<path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8L12 2zM19 14v6m-3-3h6M5 13v5m-2.5-2.5h5"/>',
  pin: '<path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
  down: '<path d="m6 9 6 6 6-6"/>', right: '<path d="m9 6 6 6-6 6"/>',
  chat: '<path d="M5 5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 3v-3l-1-1V7a2 2 0 0 1 2-2zM8 11h8"/>',
  flame: '<path d="M12 22a7 7 0 0 0 7-7c0-4-3-6-3-6 0 3-2 4-2 4 0-6-4-10-4-10 0 5-5 8-5 12a7 7 0 0 0 7 7z"/>',
  leaf: '<path d="M4 20c0-6 3-10 9-12M20 4c-7 0-14 2-14 9a5 5 0 0 0 5 5c7 0 9-7 9-14Z"/>',
  meal: '<path d="M3 13h18a9 9 0 0 1-18 0zm3 7h12M9 9c-2-2 2-3 0-5m5 5c-2-2 2-3 0-5"/>',
  cake: '<path d="M3 13h18v7H3zm0 2c3 2 4 2 7 0s4-2 7 0c2 1 3 1 4 0m-9-2V9m0-6 2 3a2 2 0 1 1-4 0l2-3z"/>',
  send: '<path d="m3 11 18-8-6 18-4-8-8-2zm8 2L21 3"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>',
  cart: '<path d="M2 4h3l3 11h10l3-8H6"/><circle cx="9" cy="20" r="1"/><circle cx="18" cy="20" r="1"/>',
  bag: '<path d="M5 8h14l2 13H3L5 8zm4 2V6a3 3 0 0 1 6 0v4"/>',
  shield: '<path d="M12 3l8 3v5c0 5-3 8-8 10-5-2-8-5-8-10V6l8-3zM8.5 12l2.4 2.4 4.8-4.8"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>'
};
const $ = id => document.getElementById(id);
function drawIcons(root = document) {
  for (const element of root.querySelectorAll('[data-icon]')) {
    const icon = icons[element.dataset.icon];
    if (icon && !element.firstElementChild) element.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" aria-hidden="true">' + icon + '</svg>');
  }
}
drawIcons();

let profile;
let profileTag;
let replyTag;
let cartRevision = -1;
let cartRequest;
let cartTimer;
let pendingMessage;
let busy = false;
let signUp = false;
let orderStream;
let trackedStatus;
let trackedId;
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const labels = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-vegetarian' };
const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

async function request(url, body, signal) {
  const headers = profileTag ? { 'X-Twiggy-Profile': profileTag } : {};
  if (url === '/api/chat' && replyTag) headers['X-Twiggy-Reply'] = replyTag;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body), signal
  });
  if (response.status === 401 && profile) endSession();
  if (response.ok && url === '/api/profile') profileTag = response.headers.get('X-Twiggy-Profile');
  return response;
}

async function api(url, body, signal) {
  const response = await request(url, body, signal);
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message ?? 'Request failed.'), { status: response.status });
  return data;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function scrollChat() {
  const panel = $('messages').parentElement;
  panel.scrollTop = panel.scrollHeight;
}
function showProfile(value) {
  profile = value;
  $('city-label').textContent = value?.city ?? 'Choose your city';
  $('account-label').textContent = value ? 'Profile' : 'Sign in';
  $('diet-label').textContent = value ? labels[value.diet] : 'Set in your profile';
  $('allergy-label').textContent = value ? value.allergens.map(name => name.replaceAll('_', ' ')).join(', ') || 'None listed' : 'Set in your profile';
  $('budget-label').textContent = value ? money.format(value.budget) : 'Set in your profile';
  $('profile-details').textContent = value ? [value.address, value.city, labels[value.diet], money.format(value.budget) + ' default budget'].join('\n') : '';
}
function displayCart(cart) {
  const amount = cart.items.reduce((sum, item) => sum + item.quantity, 0);
  $('cart-count').textContent = amount + (amount === 1 ? ' item' : ' items');
  $('cart-total').textContent = money.format(cart.total);
  $('mobile-cart').hidden = amount === 0;
  $('mobile-summary').textContent = $('cart-count').textContent + ' · ' + money.format(cart.total);
  $('checkout').disabled = !amount || busy;
  const content = $('cart-content');
  content.replaceChildren();
  if (!amount) {
    const empty = element('div', 'empty-cart');
    const icon = element('span', 'empty-icon');
    icon.dataset.icon = 'bag';
    empty.append(icon, element('h3', '', 'Your cart is empty'), element('p', '', 'Choose a dish from Genie’s suggestions to add it here.'));
    content.append(empty);
    drawIcons(content);
    return;
  }
  const list = element('div', 'cart-list');
  list.append(element('h3', '', cart.restaurant.name), element('p', '', cart.eta_minutes + ' min estimated delivery'),
    element('p', '', money.format(cart.budget - cart.total) + ' left in your ' + money.format(cart.budget) + ' cart budget'));
  for (const [index, item] of cart.items.entries()) {
    const line = element('div', 'cart-item');
    const controls = element('div', 'quantity');
    for (const delta of [-1, 1]) {
      const next = item.quantity + delta;
      const button = element('button', '', delta < 0 ? '−' : '+');
      button.type = 'button';
      button.ariaLabel = (next === 0 ? 'Remove ' : delta < 0 ? 'Decrease ' : 'Increase ') + item.name;
      button.disabled = next > 50;
      button.onclick = () => {
        const target = 'item ' + (index + 1);
        const message = next ? 'Change ' + target + ' to ' + next : 'Remove ' + target;
        void send(message, cart.revision, message.replace(target, item.name));
      };
      controls.append(button);
      if (delta < 0) controls.append(element('span', '', String(item.quantity)));
    }
    line.append(element('span', '', item.name), element('strong', '', money.format(item.line_total)), controls);
    list.append(line);
  }
  content.append(list);
}
let cartItems = 0;
let reviewingReplacement = false;
function updateCart(cart) {
  if (!profile || cart.revision <= cartRevision) return;
  cartRevision = cart.revision;
  replyTag = null;
  cartItems = cart.items.length;
  quickActions();
  displayCart(cart);
}

function endSession() {
  clearInterval(cartTimer);
  cartRequest?.abort();
  orderStream?.close();
  showProfile(null);
  quickActions();
  location.reload();
}

async function refreshCart(afterChat = false) {
  if (!profile || (!afterChat && (busy || cartRequest || document.hidden))) return;
  // An earlier read may predate the mutation even if it completes after the chat stream.
  cartRequest?.abort();
  const current = cartRequest = new AbortController();
  try {
    const cart = await api('/api/cart', undefined, AbortSignal.any([current.signal, AbortSignal.timeout(6000)]));
    if (current !== cartRequest || !profile) return;
    updateCart(cart);
    $('cart-status').textContent = reviewingReplacement ? 'Awaiting your choice in chat' : 'Live order preview';
  } catch {
    if (profile && current === cartRequest) $('cart-status').textContent = 'Couldn’t refresh cart. Retrying…';
  } finally {
    if (current === cartRequest) cartRequest = null;
  }
}
document.addEventListener('visibilitychange', () => void refreshCart());
window.addEventListener('focus', () => void refreshCart());
window.addEventListener('online', () => void refreshCart());
window.addEventListener('resize', () => {
  if ($('welcome').hidden) scrollChat();
});

const stateLabel = status => status[0] + status.slice(1).toLowerCase().replaceAll('_', ' ');
function showOrder(order, notify = false) {
  $('tracking').hidden = false;
  $('order-restaurant').textContent = order.cart.restaurant.name;
  $('order-steps').replaceChildren();
  if (order.status === 'CANCELED') $('order-steps').append(element('li', '', 'Canceled'));
  else for (const stage of stages) {
    const step = element('li', stage === order.status ? 'active' : '', stateLabel(stage));
    if (stage === order.status) step.setAttribute('aria-current', 'step');
    $('order-steps').append(step);
  }
  if (notify && trackedStatus !== order.status && trackedId === order.order_id) {
    $('messages').append(element('p', 'message assistant', 'Order update · ' + stateLabel(order.status)));
    scrollChat();
  }
  trackedStatus = order.status;
  if (['CANCELED', 'DELIVERED'].includes(order.status)) {
    orderStream?.close();
    orderStream = null;
    trackedId = order.order_id;
  } else if (trackedId !== order.order_id || !orderStream) {
    orderStream?.close();
    trackedId = order.order_id;
    orderStream = new EventSource('/api/order-events/' + order.order_id);
    orderStream.addEventListener('order', event => showOrder(JSON.parse(event.data), true));
    orderStream.onerror = () => {
      orderStream?.close();
      orderStream = null;
    };
  }
}

function quickActions(outcome, options = []) {
  const target = $('quick-actions');
  reviewingReplacement = outcome === 'replace_review';
  if (reviewingReplacement) $('cart-status').textContent = 'Awaiting your choice in chat';
  target.replaceChildren();
  const choices = outcome === 'high_total' ? [['Yes, review again', 'yes'], ['Not now', 'no']] :
    outcome === 'preview' ? [['Yes, confirm', 'yes'], ['Not now', 'no']] :
    outcome === 'replace_review' ? [['Replace cart', 'replace cart'], ['Keep cart', 'keep cart']] :
    outcome === 'budget_review' || outcome === 'high_total_budget' ? [['Approve this budget', 'approve budget'], ['Not now', 'no']] :
      options.map((label, i) => [label, 'option ' + (i + 1)]);
  target.hidden = !choices.length;
  for (const [label, message] of choices) {
    const button = element('button', '', label);
    button.type = 'button';
    button.onclick = () => void send(message, undefined, options.length ? label : message);
    target.append(button);
  }
}
async function send(message, expectedRevision, label = message) {
  if (busy || !message.trim()) return;
  if (!profile) {
    pendingMessage = message;
    openAuth(true);
    return;
  }
  busy = true;
  $('cart-content').inert = true;
  $('send').disabled = true;
  $('checkout').disabled = true;
  $('message').value = '';
  $('welcome').hidden = true;
  quickActions();
  const trace = element('details', 'trace');
  const caption = element('summary', '', 'Tool activity');
  const list = element('ul');
  trace.append(caption, list);
  trace.hidden = true;
  const assistant = element('p', 'message assistant');
  $('messages').append(element('p', 'message user', label), trace, assistant);
  const activities = [];
  let result;
  scrollChat();
  try {
    const response = await request('/api/chat', { message, expected_revision: expectedRevision });
    if (!response.ok) throw new Error((await response.json()).message);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let split;
      while ((split = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const [event, data] = frame.split('\n');
        const payload = JSON.parse(data.slice(6));
        switch (event.slice(7)) {
          case 'delta': assistant.textContent += payload.text; break;
          case 'model': {
            trace.hidden = false;
            const activity = element('li', '', payload.name + (payload.recommendation ?
              ' · recommended a matching dish' : ' · interpreted your preferences'));
            list.append(activity);
            caption.textContent = 'Genie activity · ' + activities.length + (activities.length === 1 ? ' tool' : ' tools');
            break;
          }
          case 'tool': {
            const active = activities.at(-1);
            if (payload.status === 'running') {
              const line = element('li', '', payload.name.replaceAll('_', ' ') + ' · running');
              activities.push(line);
              list.append(line);
              trace.hidden = false;
            } else if (active) active.textContent = payload.name.replaceAll('_', ' ') + ' · ' + (payload.status === 'done' ? 'completed' : 'failed');
            caption.textContent = 'Genie activity · ' + activities.length + (activities.length === 1 ? ' tool' : ' tools');
            break;
          }
          case 'cart': updateCart(payload); break;
          case 'order': showOrder(payload); break;
          case 'done': result = payload; break;
          case 'chat_error': throw new Error(payload.message);
        }
      }
      scrollChat();
    }
    if (!result || !assistant.textContent) throw new Error('The response ended early. Check your cart before trying again.');
  } catch (error) {
    result = null;
    assistant.textContent = error.message;
  } finally {
    // The server may have committed even if the stream ended before the cart frame arrived.
    await refreshCart(true);
    replyTag = null;
    if (profile && result && result.cart_revision === cartRevision) {
      quickActions(result.outcome, result.choices);
      if (reviewingReplacement || !$('quick-actions').hidden) replyTag = result.reply_tag;
    }
    busy = false;
    $('cart-content').inert = false;
    $('send').disabled = false;
    $('checkout').disabled = !cartItems || reviewingReplacement;
    if (expectedRevision === undefined) $('message').focus();
    scrollChat();
  }
}
function switchMode(create) {
  signUp = create;
  $('auth-title').textContent = create ? 'Create your Twiggy account' : 'Sign in to Twiggy';
  $('signup-fields').hidden = !create;
  $('auth-submit').textContent = create ? 'Create account' : 'Sign in';
  $('auth-mode').textContent = create ? 'Already have an account? Sign in' : 'Create an account';
  $('auth-form').elements.address.required = create;
  $('auth-form').elements.password.autocomplete = create ? 'new-password' : 'current-password';
  $('auth-error').textContent = '';
}
function openAuth(create = false) {
  switchMode(create);
  if (!$('auth-dialog').open) $('auth-dialog').showModal();
}
async function loadAccount() {
  try {
    const data = await api('/api/profile');
    showProfile(data.profile);
    clearInterval(cartTimer);
    cartTimer = setInterval(() => void refreshCart(), 5000);
    const [, orders] = await Promise.all([refreshCart(), api('/api/orders')]);
    if (profile && orders.latest) showOrder(orders.latest);
  } catch (error) {
    if (error.status !== 401) $('city-label').textContent = 'Connection unavailable';
  }
}
$('auth-mode').onclick = () => switchMode(!signUp);
$('close-dialog').onclick = () => $('auth-dialog').close();
$('close-profile').onclick = () => $('profile-dialog').close();
async function showAccount(create) {
  if (!profile) return openAuth(create);
  $('profile-dialog').showModal();
  $('mcp-url').textContent = location.origin + '/mcp';
  $('copy-mcp').textContent = 'Copy MCP URL';
  $('connection-status').textContent = 'Checking…';
  $('disconnect').hidden = true;
  try {
    const { connected } = await api('/api/auth/chatgpt');
    $('connection-status').textContent = connected ? 'Connected' : 'Not connected';
    $('disconnect').hidden = !connected;
  } catch {
    $('connection-status').textContent = 'Connection status unavailable';
  }
}
$('account').onclick = () => showAccount(false);
$('location').onclick = () => showAccount(true);
$('copy-mcp').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('mcp-url').textContent);
    $('copy-mcp').textContent = 'Copied';
  } catch {
    $('connection-status').textContent = 'Select and copy the URL below.';
  }
};
$('disconnect').onclick = async () => {
  if (!confirm('Revoke all ChatGPT connections to this Twiggy account?')) return;
  try {
    await api('/api/auth/chatgpt/disconnect', {});
    $('disconnect').hidden = true;
    $('connection-status').textContent = 'Disconnected';
  } catch {
    $('connection-status').textContent = 'Couldn’t disconnect. Please try again.';
  }
};
$('auth-form').onsubmit = async event => {
  event.preventDefault();
  if ($('auth-submit').disabled) return;
  const values = new FormData(event.currentTarget);
  $('auth-submit').disabled = true;
  $('auth-error').textContent = '';
  try {
    const data = { email: values.get('email'), password: values.get('password') };
    if (signUp) data.profile = {
      city: values.get('city'), address: values.get('address'), diet: values.get('diet'),
      budget: Number(values.get('budget')), allergens: values.get('allergens').split(',').map(value => value.trim()).filter(Boolean)
    };
    await api('/api/auth/' + (signUp ? 'signup' : 'login'), data);
    $('auth-form').reset();
    $('auth-dialog').close();
    await loadAccount();
    if (pendingMessage) {
      const message = pendingMessage;
      pendingMessage = null;
      await send(message);
    }
  } catch (error) {
    $('auth-error').textContent = error.message;
  } finally {
    $('auth-submit').disabled = false;
  }
};
$('logout').onclick = async () => {
  try { await api('/api/auth/logout', {}); endSession(); }
  catch (error) { $('profile-details').textContent = error.message; }
};
$('composer').onsubmit = event => {
  event.preventDefault();
  void send($('message').value);
};
$('checkout').onclick = () => {
  replyTag = null;
  void send('Show my cart');
};
for (const button of document.querySelectorAll('[data-prompt]')) button.onclick = () => void send(button.dataset.prompt);
api('/api/config').then(data => {
  $('city-select').replaceChildren(...data.cities.map(city => new Option(city, city)));
}).catch(() => { $('auth-error').textContent = 'The city list is unavailable. Try refreshing.'; });
void loadAccount();
