history.replaceState(null, '', '/oauth/authorize');

const $ = id => document.getElementById(id);
const expired = 'This connection request expired or is no longer valid. Start again from ChatGPT.';
let csrf;
let busy = false;

function showLogin() {
  $('review').hidden = $('allow').hidden = true;
  $('login').hidden = $('signup').hidden = $('sign-in').hidden = false;
  $('error').textContent = '';
}

async function request(path, body) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: JSON.stringify(body)
  });
  if (!response.ok) throw Object.assign(new Error(), { status: response.status, path });
  return response.json();
}

async function loadConsent(checkSignIn = false) {
  const { client, account, scopes, csrf: challenge } = await request('/oauth/consent');
  if (client !== 'ChatGPT' || !challenge || !Array.isArray(scopes) || !scopes.includes('twiggy:orders') ||
      scopes.some(scope => scope !== 'twiggy:orders' && scope !== 'offline_access')) {
    throw Object.assign(new Error(), { status: 400 });
  }
  csrf = challenge;
  $('actions').hidden = false;
  $('login').reset();
  if (!account) {
    showLogin();
    if (checkSignIn) $('error').textContent = 'You’re still signed out. Sign in here or finish creating your account in the other tab.';
    return;
  }

  $('login').hidden = $('signup').hidden = $('sign-in').hidden = true;
  $('offline').hidden = !scopes.includes('offline_access');
  $('email').textContent = account;
  $('review').hidden = $('allow').hidden = false;
}

async function proceed(action, message) {
  if (busy) return;
  busy = true;
  $('status').textContent = message;
  $('error').textContent = '';
  $('retry').hidden = true;
  const controls = document.querySelectorAll('button');
  for (const button of controls) button.disabled = true;
  try {
    await action();
  } catch (error) {
    if (error.path === '/api/auth/login' && [400, 401].includes(error.status)) {
      $('error').textContent = 'Check your email and password and try again.';
    } else if (error.status === 429) {
      $('error').textContent = 'Too many attempts. Try again in a minute.';
      $('retry').hidden = !$('actions').hidden;
    } else {
      // Never leave an old account or an uncertain authorization ready to approve.
      csrf = undefined;
      $('login').hidden = $('review').hidden = $('signup').hidden = $('actions').hidden = true;
      const invalid = [400, 403, 404, 410].includes(error.status);
      $('retry').hidden = invalid;
      $('error').textContent = invalid ? expired : [401, 409].includes(error.status)
        ? 'Your sign-in changed. Try again to review the current account.'
        : 'We couldn’t confirm the connection. Check your network and try again.';
    }
  } finally {
    $('status').textContent = '';
    for (const button of controls) button.disabled = false;
    busy = false;
  }
}

async function decide(decision) {
  const result = await request('/oauth/consent', { csrf, decision });
  const target = new URL(result.redirect_uri);
  if (target.origin !== 'https://chatgpt.com' || target.username || target.password) {
    throw Object.assign(new Error(), { status: 400 });
  }
  $('actions').hidden = true;
  location.replace(target.href);
}

$('login').onsubmit = event => {
  event.preventDefault();
  const { email, password } = event.currentTarget.elements;
  proceed(async () => {
    const login = request('/api/auth/login', { email: email.value, password: password.value });
    password.value = '';
    await login;
    await loadConsent(true);
  }, 'Signing in…');
};

$('switch').onclick = () => {
  showLogin();
  $('login').elements.email.focus();
};
$('refresh').onclick = () => proceed(() => loadConsent(true), 'Checking your sign-in…');
$('retry').onclick = () => proceed(loadConsent, 'Checking your sign-in…');
$('allow').onclick = () => proceed(() => decide('allow'), 'Connecting…');
$('deny').onclick = () => proceed(() => decide('deny'), 'Returning to ChatGPT…');
window.addEventListener('pageshow', event => {
  if (event.persisted) proceed(loadConsent, 'Checking your sign-in…');
});
proceed(loadConsent, 'Checking your sign-in…');
