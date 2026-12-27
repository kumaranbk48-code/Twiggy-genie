import { useEffect, useRef, useState } from 'react';

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const BASE_SUGGESTIONS = [
  'Spicy veg under ₹300 in 30 minutes, no peanuts',
  'Chicken biryani for two',
  'Light Jain lunch',
  'Kuch teekha chahiye, ₹300 ke andar',
  'Track my order',
];

function money(value) {
  return `₹${Number(value || 0).toLocaleString('en-IN')}`;
}

async function api(path, token, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || 'Something went wrong.');
    error.code = data.error?.code;
    throw error;
  }
  return data;
}

function LocationField({ value, onChange }) {
  const [status, setStatus] = useState(value.lat ? 'Location saved ✓' : '');
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [chatError, setChatError] = useState(null);
  const [meter, setMeter] = useState(Array(24).fill(6));
  const [showJump, setShowJump] = useState(false);
  useEffect(() => {
    document.body.classList.toggle('sheet-open', Boolean(sheet));
    const onKey = (e) => { if (e.key === 'Escape') setSheet(null); };
    window.addEventListener('keydown', onKey);
    return () => { document.body.classList.remove('sheet-open'); window.removeEventListener('keydown', onKey); };
  }, [sheet]);

  async function validate() {
    setBusy(true);
    setStatus('Checking address…');
    try {
      const data = await api('/api/location/validate', null, {
        method: 'POST',
        body: JSON.stringify({ address: value.address, city: value.city }),
      });
      onChange({ ...value, ...data.location });
      setStatus(`Valid address ✓ ${data.location.address}`);
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  }

  function useMyLocation() {
    if (!navigator.geolocation) {
      setStatus('Location is not supported in this browser.');
      return;
    }
    setBusy(true);
    setStatus('Asking for location permission…');
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        try {
          const data = await api('/api/location/reverse', null, {
            method: 'POST',
            body: JSON.stringify({ lat: position.coords.latitude, lng: position.coords.longitude }),
          });
          onChange({ ...value, ...data.location });
          setStatus(`Current location added ✓ ${data.location.address}`);
        } catch (error) {
          setStatus(error.message);
        } finally {
          setBusy(false);
        }
      },
      (error) => {
        setBusy(false);
        setStatus(error.code === 1 ? 'Location permission was denied. Enter the address manually.' : 'Could not get your location. Enter it manually.');
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }

  return (
    <div className="location-field">
      <label>Delivery address
        <input
          value={value.address || ''}
          onChange={(event) => { onChange({ ...value, address: event.target.value, lat: null, lng: null }); setStatus(''); }}
          placeholder="Flat, street, area"
        />
      </label>
      <div className="location-actions">
        <button type="button" onClick={validate} disabled={busy || !value.address}>Validate address</button>
        <button type="button" onClick={useMyLocation} disabled={busy}>📍 Use my location</button>
      </div>
      {status && <p className="location-status">{status}</p>}
      {value.lat && <small>Coordinates: {Number(value.lat).toFixed(5)}, {Number(value.lng).toFixed(5)}</small>}
    </div>
  );
}

function AuthForm({ onAuth }) {
  const params = new URLSearchParams(window.location.search);
  const resetToken = params.get('reset');
  const verifyToken = params.get('verify');
  const [mode, setMode] = useState(resetToken ? 'reset' : (localStorage.getItem('twiggy_auth_mode') || 'signup'));
  const [form, setForm] = useState({
    name: '', email: '', password: '', phone: '', address: '', city: 'Bengaluru', lat: null, lng: null,
    diet: 'veg', allergens: '', budget: 500,
  });
  const [message, setMessage] = useState('');
  const [devLink, setDevLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [chatError, setChatError] = useState(null);
  const [meter, setMeter] = useState(Array(24).fill(6));
  const [showJump, setShowJump] = useState(false);
  useEffect(() => {
    document.body.classList.toggle('sheet-open', Boolean(sheet));
    const onKey = (e) => { if (e.key === 'Escape') setSheet(null); };
    window.addEventListener('keydown', onKey);
    return () => { document.body.classList.remove('sheet-open'); window.removeEventListener('keydown', onKey); };
  }, [sheet]);
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});

  useEffect(() => {
    // Strip account tokens from the URL/history immediately.
    if (verifyToken || resetToken) window.history.replaceState({}, '', window.location.pathname);
    if (!verifyToken) return;
    setBusy(true);
    api('/api/auth/verify-email', null, { method: 'POST', body: JSON.stringify({ token: verifyToken }) })
      .then((data) => onAuth(data.token, data.user))
      .catch((err) => setError(err.message))
      .finally(() => setBusy(false));
  }, [verifyToken]);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    setDevLink('');
    const errors = {};
    if (mode === 'signup' && !form.name.trim()) errors.name = 'Name is required.';
    if (mode !== 'reset' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) errors.email = 'Enter a valid email address.';
    if (mode !== 'forgot' && (form.password.length < 8 || !/[A-Za-z]/.test(form.password) || !/[0-9]/.test(form.password))) {
      errors.password = 'Use at least 8 characters with a letter and a number.';
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length) { setBusy(false); return; }
    try {
      if (mode === 'signup') {
        const data = await api('/api/auth/signup', null, {
          method: 'POST',
          body: JSON.stringify({
            ...form,
            budget: Number(form.budget),
            allergens: form.allergens.split(',').map((x) => x.trim()).filter(Boolean),
          }),
        });
        if (data.token && data.user) onAuth(data.token, data.user);
        else { setMessage(data.message); setMode('login'); }
      } else if (mode === 'login') {
        const data = await api('/api/auth/login', null, {
          method: 'POST', body: JSON.stringify({ email: form.email, password: form.password }),
        });
        onAuth(data.token, data.user);
      } else if (mode === 'forgot') {
        const data = await api('/api/auth/forgot-password', null, {
          method: 'POST', body: JSON.stringify({ email: form.email }),
        });
        setMessage(data.message);
        setDevLink(data.dev_reset_link || '');
      } else if (mode === 'reset') {
        const data = await api('/api/auth/reset-password', null, {
          method: 'POST', body: JSON.stringify({ token: resetToken, password: form.password }),
        });
        window.history.replaceState({}, '', window.location.pathname);
        onAuth(data.token, data.user);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function resendVerification() {
    try {
      const data = await api('/api/auth/resend-verification', null, {
        method: 'POST', body: JSON.stringify({ email: form.email }),
      });
      setMessage(data.message);
      setDevLink(data.dev_verification_link || '');
    } catch (err) { setError(err.message); }
  }

  const field = (name) => ({
    value: form[name],
    onChange: (event) => setForm({ ...form, [name]: event.target.value }),
  });

  return (
    <main className="auth-page">
      <section className="hero">
        <div className="logo">🛵 Twiggy Genie</div>
        <h1>Order food by chatting.</h1>
        <p>Tell Genie what you crave. It checks your diet, allergens and budget, builds a safe cart, and waits for your yes.</p>
      </section>

      <form className="card auth-card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === 'signup' ? 'active' : ''} onClick={() => { setMode('signup'); setMessage(''); setError(''); setForm((f) => ({ ...f, password: '' })); }}>Sign up</button>
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setMessage(''); setError(''); setForm((f) => ({ ...f, password: '' })); }}>Log in</button>
        </div>
        {mode === 'signup' && <label>Name<input id="name" name="name" autoComplete="name" required {...field('name')} placeholder="Your Name" />{fieldErrors.name && <small className="error">{fieldErrors.name}</small>}</label>}
        {mode !== 'reset' && <label>Email<input id="email" name="email" autoComplete="email" required type="email" {...field('email')} placeholder="you@example.com" />{fieldErrors.email && <small className="error">{fieldErrors.email}</small>}{error && /already has an account/.test(error) && <small className="error" role="alert">That email already has an account. <button type="button" className="link-button" onClick={() => { setMode('login'); setError(''); }}>Log in instead</button></small>}</label>}
        {mode === 'signup' && <label>Phone (optional)<input id="phone" name="phone" autoComplete="tel" type="tel" {...field('phone')} placeholder="+91…" /></label>}
        {mode !== 'forgot' && (
          <label>{mode === 'reset' ? 'New password' : 'Password'}
            <input id="password" name="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required type={showPassword ? 'text' : 'password'} minLength="8" {...field('password')} placeholder="8+ chars, letter + number" />
            {fieldErrors.password && <small className="error">{fieldErrors.password}</small>}
          </label>
        )}
        {mode !== 'forgot' && <label className="check-row"><input type="checkbox" checked={showPassword} onChange={(event) => setShowPassword(event.target.checked)} /> Show password</label>}
        {mode === 'signup' && (
          <details className="optional-profile">
            <summary>Optional: address, diet, allergens, budget</summary>
            <LocationField value={form} onChange={setForm} />
            <div className="two-col">
              <label>City<select {...field('city')}>{CITIES.map((city) => <option key={city}>{city}</option>)}</select></label>
              <label>Diet<select {...field('diet')}>
                <option value="veg">Vegetarian</option><option value="jain">Jain</option>
                <option value="eggetarian">Eggetarian</option><option value="nonveg">Non-veg</option>
              </select></label>
            </div>
            <label>Allergens<input {...field('allergens')} placeholder="peanut, dairy, gluten" /></label>
            <label>Default budget (₹)<input type="number" min="0" {...field('budget')} /></label>
          </details>
        )}
        {message && <p className="success">{message}</p>}
        {devLink && <p className="dev-link">Demo link: <a href={devLink}>{devLink}</a></p>}
        {error && !/already has an account/.test(error) && <p className="error" role="alert">{error.replace(/ Log in instead\.?$/, '')} {/already has an account/.test(error) && <button type="button" className="link-button" onClick={() => { setMode('login'); setError(''); }}>Log in instead</button>}</p>}
        <button className="primary" disabled={busy}>
          {busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : mode === 'login' ? 'Log in' : mode === 'forgot' ? 'Send reset link' : 'Reset password'}
        </button>
        {mode === 'login' && (
          <div className="auth-links">
            <button type="button" onClick={() => { setMode('forgot'); setMessage(''); setError(''); setForm((f) => ({ ...f, password: '' })); }}>Forgot password?</button>
          </div>
        )}
      </form>
    </main>
  );
}

function DishCards({ dishes, onSend }) {
  if (!dishes?.length) return null;
  return (
    <div className="dish-cards">
      {dishes.map((dish) => (
        <div className="dish-card" key={dish.id}>
          <div className="dish-card-info">
            <strong>{dish.quantity} × {dish.name}</strong>
            <small>{dish.restaurant_name} • {money(dish.price)} • ETA {dish.eta_minutes} min • ★ {dish.rating}</small>
            {dish.allergen_status && <small>{dish.allergen_status}</small>}
          </div>
          <button type="button" onClick={() => onSend(`add ${dish.quantity} ${dish.name} from ${dish.restaurant_name}`)}>
            Add
          </button>
        </div>
      ))}
    </div>
  );
}

function AssistantReply({ text, onSend, dishes, confirmationLabel, nextAction, needsConfirmation, isLatest }) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const hasYesNo = lines.some((l) => /reply yes/i.test(l));
  const blocks = [];
  let list = null;
  for (const line of lines) {
    if (/reply yes/i.test(line)) continue;
    const parts = line.split(/\s*•\s*/).filter(Boolean);
    const planParts = parts.map((part) => part.match(/^(Subtotal|Delivery|Total|ETA)\s*:\s*(.*)$/i)).filter(Boolean);
    if (planParts.length && planParts.length >= parts.length - 1) {
      list = null;
      for (const plan of planParts) blocks.push({ type: 'plan', label: plan[1], value: plan[2] });
      continue;
    }
    const bullet = line.match(/^(?:•|-|\*|\d+\.)\s*(.*)$/);
    const plan = line.match(/^(Subtotal|Delivery|Total|ETA)\s*:\s*(.*)$/i);
    const alt = line.match(/^(Closest(?: safe)? alternative|Suggested|I found a safe option|I found an option)\s*:\s*(.*)$/i);
    if ((plan || alt) && !bullet) { /* handled below */ }
    else if (bullet) { if (!list) { list = []; blocks.push({ type: 'list', items: list }); } list.push(bullet[1]); continue; }
    list = null;
    if (plan) blocks.push({ type: 'plan', label: plan[1], value: plan[2] });
    else if (alt) blocks.push({ type: 'plan', label: alt[1], value: alt[2] || '', pendingValue: !alt[2] });
    else blocks.push({ type: 'p', text: line });
  }
  return (
    <>
      {blocks.filter((b) => (b.type !== 'plan' || (b.value && !b.value.startsWith('__'))) && (b.type !== 'list' || b.items.some((x) => x.trim())) && (b.type !== 'text' || b.text.trim())).map((b, i) => b.type === 'list'
        ? <ul key={i}>{b.items.filter((item) => item.trim()).map((item, j) => <li key={j}>{item}</li>)}</ul>
        : b.type === 'plan'
          ? <div className={`plan-row ${/^total$/i.test(b.label) ? 'plan-total' : ''} ${b.value.length > 40 ? 'plan-alt' : ''}`} key={i}><span className="name label">{b.label}</span><span className="amt value">{b.value}</span></div>
          : <p key={i}>{b.text}</p>)}
      <DishCards dishes={dishes} onSend={onSend} />
      {isLatest && onSend && /increase the budget or ETA|relax the budget/i.test(text) && (
        <div className="reply-actions">
          <button className="yes" onClick={() => onSend('increase the budget a little')}>Increase budget</button>
          <button className="no" onClick={() => onSend('widen the ETA a little')}>Widen ETA</button>
        </div>
      )}
      {isLatest && (hasYesNo || needsConfirmation) && onSend && (
        <div className="reply-actions">
          <button className="yes" onClick={() => onSend(nextAction === 'place_order' ? 'place this order' : 'yes')}>
            {confirmationLabel || 'Yes'}
          </button>
          <button className="no" onClick={() => onSend('no')}>No</button>
        </div>
      )}
    </>
  );
}

function ToolTrace({ tools }) {
  if (!tools?.length) return null;
  tools = tools.filter((t, i) => tools.findIndex((x) => x.name === t.name && x.summary === t.summary) === i);
  return (
    <details className="tool-trace">
      <summary>How Genie checked this · {tools.length} step{tools.length === 1 ? '' : 's'}</summary>
      {tools.map((tool, index) => (
        <div className="tool-row" key={`${tool.name}-${index}`}>
          <span>{tool.ok === false ? '⚠️' : '✓'} {{search_restaurants:'Searched restaurants',search_dishes:'Searched dishes',get_menu:'Checked menu',add_to_cart:'Added to cart',update_cart_item:'Updated quantity',remove_from_cart:'Removed item',clear_cart:'Started a fresh cart',view_cart:'Checked cart',preview_order:'Created preview',place_order:'Placed order',track_order:'Tracked order',cancel_order:'Cancelled order'}[tool.name] || tool.name}</span>
          <small>{tool.summary || ''}</small>
        </div>
      ))}
    </details>
  );
}

function CartPanel({ cart, token, onCart, onSend, needsConfirmation, confirmationLabel, pendingProposal }) {
  async function changeQuantity(item, quantity) {
    const data = await api(`/api/cart/items/${item.dish.id}`, token, {
      method: 'PATCH', body: JSON.stringify({ quantity }),
    });
    onCart(data.cart);
  }
  async function clear() {
    const data = await api('/api/cart', token, { method: 'DELETE' });
    onCart(data.cart);
  }
  return (
    <aside className="card cart-panel">
      <div className="panel-title"><h2>Live cart</h2>{cart?.items?.length > 0 && <button onClick={clear}>Clear</button>}</div>
{pendingProposal?.length > 0 && (
        <div className="warning">
          <strong>Proposal — your cart has not changed yet</strong>
          {pendingProposal.map((dish) => (
            <p key={dish.id}>{dish.quantity} × {dish.name} from {dish.restaurant_name} — {money(dish.line_total)} • ETA {dish.eta_minutes} min</p>
          ))}
          <div className="group-actions">
            <button className="primary" onClick={() => onSend('yes')}>Yes</button>
            <button onClick={() => onSend('no')}>No</button>
          </div>
        </div>
      )}
      {!cart?.items?.length ? <p className="muted">{pendingProposal?.length ? 'Nothing is in your cart yet. Say yes to put the proposal in your cart.' : 'Your cart is empty. Ask Genie for something tasty.'}</p> : (
        <>
          <p className="restaurant-name">{cart.restaurant?.name} • {cart.restaurant?.status_label} • {cart.eta_minutes} min</p>
          {cart.items.map((item) => (
            <div className="cart-item" key={item.dish.id}>
              <div className="cart-item-info"><strong>{item.dish.name}</strong><small>{money(item.dish.price)} • spice {item.dish.spice_level}/5 • {item.dish.veg_type}</small>
              {!item.dish.safe_for_user && <small className="error">Not safe: {item.dish.safety_reasons.join('; ')}</small>}</div>
              <div className="qty">
                <button onClick={() => changeQuantity(item, item.quantity - 1)}>−</button><span>{item.quantity}</span>
                <button onClick={() => changeQuantity(item, item.quantity + 1)}>+</button>
              </div>
              <strong>{money(item.line_total)}</strong>
            </div>
          ))}
          <div className="totals">
            <span>Subtotal <b>{money(cart.subtotal)}</b></span>
            <span>Delivery <b>{cart.delivery_fee ? money(cart.delivery_fee) : 'Free'}</b></span>
            <span className="grand">Total <b>{money(cart.total)}</b></span>
          </div>
          {cart.warnings?.map((warning) => <p className="warning" key={warning}>⚠️ {warning}</p>)}
          {needsConfirmation && !pendingProposal?.length && cart.can_order !== false && <button className="primary" onClick={() => onSend(confirmationLabel === 'Place this order' ? 'place this order' : 'yes')}>{confirmationLabel || 'Place this order'}</button>}
        </>
      )}
    </aside>
  );
}

function ProfilePanel({ user, token, onUser, onCart, tokenForCart, onDeleteAccount }) {
  const [form, setForm] = useState({
    address: user.address || '', city: user.city, lat: user.lat, lng: user.lng, diet: user.diet,
    allergens: (user.allergens || []).join(', '), budget: user.budget, phone: user.phone || '',
  });
  const [saved, setSaved] = useState(false);
  async function save(event) {
    event.preventDefault();
    const data = await api('/api/profile', token, {
      method: 'PATCH',
      body: JSON.stringify({
        ...form, budget: Number(form.budget),
        allergens: form.allergens.split(',').map((x) => x.trim()).filter(Boolean),
      }),
    });
    localStorage.setItem('twiggy_user', JSON.stringify(data.user));
    onUser(data.user);
    if (onCart && tokenForCart) {
      const cartData = await api('/api/cart', tokenForCart).catch(() => null);
      if (cartData) onCart(cartData.cart);
    }
    setSaved(true);
  }
  const field = (name) => ({
    value: form[name],
    onChange: (event) => { setForm({ ...form, [name]: event.target.value }); setSaved(false); },
  });
  return (
    <details className="card profile-panel">
      <summary><span>🛡️ Profile & safety rules</span><span aria-hidden="true">›</span></summary>
      <form onSubmit={save}>
        <LocationField value={form} onChange={(next) => { setForm(next); setSaved(false); }} />
        <div className="two-col">
          <label>City<select {...field('city')}>{CITIES.map((city) => <option key={city}>{city}</option>)}</select></label>
          <label>Diet<select {...field('diet')}>
            <option value="veg">Vegetarian</option><option value="jain">Jain</option>
            <option value="eggetarian">Eggetarian</option><option value="nonveg">Non-veg</option>
          </select></label>
        </div>
        <label>Allergens<input {...field('allergens')} placeholder="peanut, dairy" /></label>
        <label>Budget (₹)<input type="number" min="0" {...field('budget')} /></label>
        <label>Phone<input type="tel" autoComplete="tel" {...field('phone')} placeholder="+91…" /></label>
        <button className="primary">{saved ? 'Saved ✓' : 'Save profile'}</button>
        <button type="button" className="danger" onClick={async () => {
          if (!window.confirm('Delete your account, cart, orders and group orders? This cannot be undone.')) return;
          try {
            await api('/api/profile', token, { method: 'DELETE' });
            onDeleteAccount?.();
          } catch (error) { alert(error.message); }
        }}>Delete account</button>
      </form>
    </details>
  );
}

function SuggestionsPanel({ token, onSend }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    api('/api/suggestions', token).then(setData).catch(() => {});
  }, [token]);
  if (!data) return <aside className="card suggestions-panel"><h2>Ideas for you</h2><p className="muted">Loading suggestions…</p></aside>;
  return (
    <aside className="card suggestions-panel">
      <h2>{data.meal[0].toUpperCase() + data.meal.slice(1)} ideas</h2>
      <p className="muted">
        {data.city}{data.weather ? ` • ${Math.round(data.weather.temperature_c)}°C, ${data.weather.condition}` : ''}
      </p>
      <div className="suggestion-chips">
        {data.suggestions.map((suggestion) => (
          <button key={suggestion.text} onClick={() => onSend(suggestion.message)}>{suggestion.text}</button>
        ))}
      </div>
    </aside>
  );
}

function GroupPanel({ token, initialCode, onCart, user }) {
  const [code, setCode] = useState(initialCode || '');
  const [group, setGroup] = useState(null);
  const [shareUrl, setShareUrl] = useState('');
  const [guestName, setGuestName] = useState(user?.name || '');
  const [query, setQuery] = useState('');
  const [dishes, setDishes] = useState([]);
  const [message, setMessage] = useState('');

  async function load(nextCode = code) {
    if (!nextCode) return;
    const data = await api(`/api/groups/${nextCode}`, token);
    setGroup(data.group);
    setCode(data.group.code);
    const menu = await api(`/api/groups/${data.group.code}/menu?query=${encodeURIComponent(query)}`, token);
    setDishes(menu.dishes);
  }

  useEffect(() => { if (initialCode) load(initialCode).catch((error) => setMessage(error.message)); }, [initialCode]);

  async function create() {
    const data = await api('/api/groups', token, { method: 'POST', body: '{}' });
    setGroup(data.group);
    setCode(data.group.code);
    setShareUrl(data.share_url);
    await load(data.group.code);
  }

  async function addDish(dish) {
    try {
      const data = await api(`/api/groups/${code}/items`, token, {
        method: 'POST',
        body: JSON.stringify({ guest_name: guestName || user?.name || 'Guest', dish_id: dish.id, quantity: 1 }),
      });
      setGroup(data.group);
      setMessage(`${dish.name} added for ${guestName || user?.name || 'Guest'}.`);
    } catch (error) {
      setMessage(error.message);
    }
  }

  async function importGroup() {
    try {
      const data = await api(`/api/groups/${code}/import`, token, { method: 'POST', body: '{}' });
      setGroup(data.group);
      onCart?.(data.cart);
      setMessage('Group items imported to your cart. Ask Genie to preview the order.');
    } catch (error) {
      setMessage(error.message);
    }
  }

  return (
    <aside className="card group-panel">
      <h2>Group order</h2><p className="muted">Start a group order or join with a code.</p>
      {!group && token && <button className="primary" onClick={create}>Start a group order</button>}
      {!group && (
        <div className="group-join">
          <input value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="Group code" />
          <button onClick={() => load()}>Join</button>
        </div>
      )}
      {group && (
        <>
          <p><strong>Code:</strong> {group.code} • Host: {group.host_name} • {group.status}</p>
          <p className="muted">Safety rules: {group.safety_applied.diet}{group.safety_applied.allergens.length ? `, no ${group.safety_applied.allergens.join(', ')}` : ''}</p>
          {shareUrl && <p className="share-link">Share: <a href={shareUrl}>{shareUrl}</a></p>}
          <label>Your name<input value={guestName} onChange={(event) => setGuestName(event.target.value)} placeholder="Friend name" /></label>
          <div className="group-search">
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search safe dishes" />
            <button onClick={() => load()}>Search</button>
          </div>
          <div className="group-dishes">
            {dishes.slice(0, 8).map((dish) => (
              <button key={dish.id} onClick={() => addDish(dish)}>
                <span>{dish.name}<small>{dish.restaurant_name} • {dish.eta_minutes} min</small></span><b>{money(dish.price)} +</b>
              </button>
            ))}
          </div>
          <h3>Group items</h3>
          {group.items.length ? group.items.map((item) => (
            <p key={item.id}>{item.guest_name}: {item.quantity} × {item.name} — {money(item.line_total)}</p>
          )) : <p className="muted">No items yet.</p>}
          <p><strong>Subtotal:</strong> {money(group.subtotal)}</p>
          <div className="group-actions">
            <button onClick={() => load()}>Refresh items</button>
            {token && user && group.host_user_id === user.id && <button className="primary" onClick={importGroup}>Add these items to my cart</button>}
          </div>
        </>
      )}
      {message && <p className="success">{message}</p>}
    </aside>
  );
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const initialGroupCode = params.get('group') || '';
  const [token, setToken] = useState(() => localStorage.getItem('twiggy_token') || '');
  const [user, setUser] = useState(() => { try { return JSON.parse(localStorage.getItem('twiggy_user') || 'null'); } catch { localStorage.removeItem('twiggy_user'); localStorage.removeItem('twiggy_token'); return null; } });
  const [messages, setMessages] = useState(() => {
    try {
      const savedUser = JSON.parse(localStorage.getItem('twiggy_user') || 'null');
      const saved = savedUser ? JSON.parse(localStorage.getItem(`twiggy_chat_${savedUser.id}`) || 'null') : null;
      if (Array.isArray(saved) && saved.length) return saved;
    } catch { /* start fresh */ }
    return [{ role: 'assistant', text: 'Hi! Tell me what you feel like eating. I’ll check your diet/allergens, show a cart preview, and wait for your yes.', tools: [] }];
  });
  const [input, setInput] = useState('');
  const [cart, setCart] = useState(null);
  const [order, setOrder] = useState(null);
  const [needsConfirmation, setNeedsConfirmation] = useState(() => localStorage.getItem('twiggy_needs_confirmation') === 'true');
  const [confirmationLabel, setConfirmationLabel] = useState('Yes');
  const [pendingProposal, setPendingProposal] = useState(null);
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [chatError, setChatError] = useState(null);
  const [meter, setMeter] = useState(Array(24).fill(6));
  const [showJump, setShowJump] = useState(false);
  const sheetRef = useRef(null);
  const sheetOpenerRef = useRef(null);
  function openSheet(name, event) {
    sheetOpenerRef.current = event?.currentTarget || document.activeElement;
    setSheet(name);
  }
  function closeSheet() {
    setSheet(null);
    // Return focus to the button that opened the sheet.
    requestAnimationFrame(() => sheetOpenerRef.current?.focus?.());
  }
  useEffect(() => {
    document.body.classList.toggle('sheet-open', Boolean(sheet));
    if (!sheet) return () => document.body.classList.remove('sheet-open');
    // Move focus into the sheet, keep Tab inside it, Esc closes it.
    const focusables = () => [...(sheetRef.current?.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
    ) || [])].filter((el) => el.offsetParent !== null);
    requestAnimationFrame(() => (focusables()[0] || sheetRef.current)?.focus?.());
    const onKey = (e) => {
      if (e.key === 'Escape') { closeSheet(); return; }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) { e.preventDefault(); sheetRef.current?.focus?.(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!sheetRef.current?.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { document.body.classList.remove('sheet-open'); window.removeEventListener('keydown', onKey); };
  }, [sheet]);
  const [speak, setSpeak] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [voiceState, setVoiceState] = useState('idle');
  const [voiceText, setVoiceText] = useState('');
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const recognitionRef = useRef(null);
  const voiceTimerRef = useRef(null);
  const bottomRef = useRef(null);
  const lastOrderStatusRef = useRef(null);

  function onAuth(nextToken, nextUser) {
    // Clear previous account's thread before rendering anything.
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(`twiggy_chat_${nextUser.id}`) || 'null'); } catch { saved = null; }
    setMessages(Array.isArray(saved) && saved.length ? saved : [{ role: 'assistant', text: 'Hi! Tell me what you feel like eating. I’ll check your diet/allergens, show a cart preview, and wait for your yes.', tools: [] }]);
    setCart(null); setOrder(null); setPendingProposal(null); setNeedsConfirmation(false); setSheet(null);
    localStorage.setItem('twiggy_token', nextToken);
    localStorage.setItem('twiggy_user', JSON.stringify(nextUser));
    setToken(nextToken);
    setUser(nextUser);
  }

  async function logout() {
    if (token) await api('/api/auth/logout', token, { method: 'POST', body: '{}' }).catch(() => null);
    localStorage.removeItem('twiggy_token');
    localStorage.removeItem('twiggy_needs_confirmation');
    localStorage.setItem('twiggy_auth_mode', 'login');
    localStorage.removeItem('twiggy_user');
    setToken('');
    setUser(null);
    setCart(null);
    setOrder(null);
    setMessages([{ role: 'assistant', text: 'Hi! Tell me what you feel like eating.', tools: [] }]);
    setPendingProposal(null); setNeedsConfirmation(false); setSheet(null);
  }

  useEffect(() => {
    if (!token) return;
    api('/api/cart', token).then((data) => setCart(data.cart)).catch(() => logout());
    api('/api/chat/history', token).then((data) => {
      if (data.messages?.length) setMessages(data.messages);
    }).catch(() => {});
    api('/api/orders?limit=1', token).then((data) => setOrder(data.orders[0] || null)).catch(() => {});
  }, [token]);

  useEffect(() => {
    const el = bottomRef.current?.parentElement;
    if (!el || el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
    if (user?.id) localStorage.setItem(`twiggy_chat_${user.id}`, JSON.stringify(messages.slice(-50)));
  }, [messages, user?.id]);

  useEffect(() => {
    if (!chatError) return undefined;
    const t = setTimeout(() => setChatError(null), 10000);
    return () => clearTimeout(t);
  }, [chatError]);

  useEffect(() => {
    if (voiceState !== 'error') return undefined;
    const t = setTimeout(() => setVoiceState('idle'), 8000);
    return () => clearTimeout(t);
  }, [voiceState]);

  useEffect(() => {
    localStorage.setItem('twiggy_needs_confirmation', String(needsConfirmation));
  }, [needsConfirmation]);

  // G3: live order status is pushed into the chat over SSE.
  useEffect(() => {
    if (!token || !order?.id || ['DELIVERED', 'CANCELLED'].includes(order.status)) return undefined;
    const controller = new AbortController();
    async function listen() {
      try {
        const response = await fetch(`/api/orders/${order.id}/stream`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const events = buffer.split('\n\n');
          buffer = events.pop() || '';
          for (const rawEvent of events) {
            const dataText = rawEvent.match(/^data: (.+)$/m)?.[1];
            if (!dataText) continue;
            const nextOrder = JSON.parse(dataText).order;
            setOrder(nextOrder);
            if (lastOrderStatusRef.current && lastOrderStatusRef.current !== nextOrder.status) {
              setMessages((old) => {
                const text = `Order ${nextOrder.id} • ${nextOrder.status.replaceAll('_', ' ')} • Total ${money(nextOrder.total)}${['DELIVERED','CANCELLED'].includes(nextOrder.status) ? '' : ` • ETA ${nextOrder.eta_minutes} min`}`;
                const idx = old.findIndex((m) => m.orderCardId === nextOrder.id);
                if (idx >= 0) { const copy = [...old]; copy[idx] = { ...copy[idx], text }; return copy; }
                return [...old, { role: 'assistant', text, tools: [], orderCardId: nextOrder.id }];
              });
            }
            lastOrderStatusRef.current = nextOrder.status;
          }
        }
      } catch {
        // Polling fallback below still updates the order panel.
      }
    }
    listen();
    const timer = setInterval(() => {
      api(`/api/orders/${order.id}`, token).then((data) => setOrder(data.order)).catch(() => {});
    }, 3000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [token, order?.id]);

  function speakReply(text) {
    if (!('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text.replace(/[•✅⚠️]/g, ''));
    const voices = window.speechSynthesis.getVoices();
    utterance.voice = voices.find((voice) => voice.lang === 'en-IN' && /natural|neural|google|microsoft/i.test(voice.name))
      || voices.find((voice) => voice.lang === 'en-IN')
      || voices.find((voice) => voice.lang?.startsWith('en'))
      || null;
    utterance.lang = 'en-IN';
    utterance.rate = 0.96;
    utterance.pitch = 1;
    utterance.onstart = () => setSpeaking(true);
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utterance);
  }

  async function send(messageText) {
    const text = String(messageText || input).trim();
    if (!text || busy) return;
    setChatError(null);
    if (voiceState === 'error') setVoiceState('idle');
    setInput('');
    document.querySelector('.composer textarea')?.style.setProperty('height', '');
    setVoiceText('');
    setBusy(true);
    setNeedsConfirmation(false);
    setConfirmationLabel('Yes');
    setPendingProposal(null);
    setMessages((old) => [...old, { role: 'user', text, tools: [] }, { role: 'assistant', text: '', tools: [] }]);
    try {
      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: text }),
      });
      if (!response.ok || !response.body) throw new Error('Chat failed. Please log in again.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalResult = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const rawEvent of events) {
          const eventName = rawEvent.match(/^event: (.+)$/m)?.[1];
          const dataText = rawEvent.match(/^data: (.+)$/m)?.[1];
          if (!eventName || !dataText) continue;
          const data = JSON.parse(dataText);
          if (eventName === 'tool_result') {
            setMessages((old) => {
              const copy = [...old];
              copy[copy.length - 1] = { ...copy[copy.length - 1], tools: [...copy[copy.length - 1].tools, data] };
              return copy;
            });
          }
          if (eventName === 'delta') {
            setMessages((old) => {
              const copy = [...old];
              copy[copy.length - 1] = { ...copy[copy.length - 1], text: copy[copy.length - 1].text + data.text };
              return copy;
            });
          }
          if (eventName === 'done') finalResult = data;
          if (eventName === 'error') throw new Error(data.error.message);
        }
      }
      if (finalResult) {
        setChatError(null);
    if (voiceState === 'error') setVoiceState('idle');
        setCart(finalResult.cart);
        if (finalResult.order) {
          lastOrderStatusRef.current = finalResult.order.status;
          setOrder(finalResult.order);
        }
        setNeedsConfirmation(finalResult.needs_confirmation || finalResult.needs_substitution_confirmation);
        setPendingProposal(finalResult.needs_proposal_confirmation ? finalResult.dishes : null);
        setConfirmationLabel(finalResult.confirmation_label || 'Yes');
        setMessages((old) => {
          const copy = [...old];
          copy[copy.length - 1] = {
            ...copy[copy.length - 1],
            text: finalResult.reply,
            dishes: finalResult.dishes || [],
            confirmationLabel: finalResult.confirmation_label || null,
            nextAction: finalResult.next_action || null,
            needsConfirmation: Boolean(finalResult.needs_confirmation),
          };
          return copy;
        });
        if (speak) speakReply(finalResult.reply);
      }
    } catch (error) {
      setMessages((old) => old.slice(0, -1));
      setChatError({ message: error.message, retryText: text });
      const fresh = await api('/api/cart', token).catch(() => null);
      if (fresh) setCart(fresh.cart);
    } finally {
      setBusy(false);
    }
  }

  function stopVoice(cancel = false) {
    clearInterval(voiceTimerRef.current);
    if (recognitionRef.current) {
      if (cancel) recognitionRef.current.abort();
      else recognitionRef.current.stop();
    }
    setVoiceState('idle');
    if (cancel) setVoiceText('');
    else if (voiceText) setInput(voiceText);
  }

  function startVoice() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      setVoiceState('error');
      setVoiceText('Voice input is not supported in this browser. Try Chrome.');
      return;
    }
    const recognition = new Recognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = true;
    recognition.continuous = true;
    recognition.onresult = (event) => { window.__twiggyHeard = true;
      let transcript = '';
      for (const result of event.results) transcript += result[0].transcript;
      setVoiceText(transcript);
    };
    recognition.onerror = (event) => {
      clearInterval(voiceTimerRef.current);
      setVoiceState('error');
      setVoiceText(event.error === 'not-allowed'
        ? 'Microphone permission was denied. Allow microphone access or type your order.'
        : `Voice error: ${event.error}. Please try again or type.`);
    };
    recognition.onend = () => {
      clearInterval(voiceTimerRef.current);
      setVoiceState((state) => (state === 'listening' ? 'idle' : state));
    };
    recognitionRef.current = recognition;
    window.__twiggyHeard = false;
    const noInputTimer = setTimeout(() => {
      if (!window.__twiggyHeard) {
        try { recognition.stop(); } catch { /* already stopped */ }
        clearInterval(voiceTimerRef.current);
        setVoiceState('error');
        setVoiceText('No microphone found. Check your browser permission and try again.');
      }
    }, 2000);
    navigator.mediaDevices?.getUserMedia({ audio: true }).then((stream) => {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const analyser = ctx.createAnalyser();
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0; for (const v of data) sum += ((v - 128) / 128) ** 2;
        const rms = Math.sqrt(sum / data.length);
        setMeter(Array.from({ length: 24 }, (_, i) => Math.min(20, 4 + Math.round(rms * 16 * (0.6 + (i % 5) / 5)))));
        if (recognitionRef.current) requestAnimationFrame(tick);
        else stream.getTracks().forEach((t) => t.stop());
      };
      tick();
    }).catch(() => {});
    setVoiceText('');
    setVoiceSeconds(0);
    setVoiceState('listening');
    recognition.start();
    voiceTimerRef.current = setInterval(() => setVoiceSeconds((seconds) => seconds + 1), 1000);
  }

  if (!token || !user) {
    if (initialGroupCode) {
      return (
        <main className="guest-group-page">
          <div className="logo">🛵 Twiggy Genie</div>
          <GroupPanel token="" initialCode={initialGroupCode} />
          <p><a href="/">Host login / sign up</a></p>
        </main>
      );
    }
    return <AuthForm onAuth={onAuth} />;
  }

  return (
    <main className="app-shell">
      <header>
        <div className="logo">🛵 Twiggy Genie</div>
        <button className="menu-button" aria-label="Menu" aria-expanded={sheet === 'account'} onClick={(e) => openSheet('account', e)}>☰</button>
        <div className="profile-chip">
          <span>{user.name} • {user.city} • {user.diet}{user.allergens?.length ? ` • no ${user.allergens.join(', ')}` : ''}</span>
          <button onClick={logout}>Log out</button>
        </div>
      </header>

      <section className="layout">
        <div className="card chat-card">
          <div className="messages" onScroll={(e) => { const el = e.currentTarget; setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 80); }}>
            {messages.length <= 1 && (
            <div className="empty-state">
              <h2>What are you craving?</h2><p>Tell Genie what you feel like eating. It checks your diet, allergens and budget first.</p>
              <div className="suggestions">
                <button onClick={() => send('Spicy veg under ₹300 in 30 minutes')}>Spicy veg under ₹300</button>
                <button onClick={() => send('Light Jain lunch')}>Light Jain lunch</button>
                <button onClick={() => send('Dessert under ₹200')}>Dessert under ₹200</button>
              </div>
            </div>
          )}
          {messages.filter((m) => !(messages.length <= 1 && m.role === 'assistant')).map((message, index) => (
              <div className={`message ${message.role}`} key={index}>
                <div className="bubble">{message.role === 'assistant' ? <AssistantReply text={message.text} onSend={send} dishes={message.dishes} confirmationLabel={message.confirmationLabel} nextAction={message.nextAction} needsConfirmation={message.needsConfirmation} isLatest={index === messages.length - 1} /> : message.text}{busy && index === messages.length - 1 && !message.text && <span className="typing" aria-live="polite" aria-label="Genie is thinking"><i /><i /><i /> Genie is checking your diet and budget...</span>}</div>
                <ToolTrace tools={message.tools} />
              </div>
            ))}
            <div ref={bottomRef} />
          </div>

          <div className="suggestions">
            {(user.diet === 'nonveg' || user.diet === 'eggetarian'
              ? BASE_SUGGESTIONS
              : BASE_SUGGESTIONS.filter((x) => !/chicken/i.test(x)).concat('Paneer biryani for two')
            ).map((suggestion) => <button key={suggestion} onClick={() => send(suggestion)}>{suggestion}</button>)}
          </div>

          {voiceState !== 'idle' && (
            <div className={`voice-box ${voiceState}`}>
              <div className="voice-status">
                <span className={voiceState === 'listening' ? 'recording-dot' : ''} />
                {voiceState === 'listening' ? `Listening… ${voiceSeconds}s` : 'Voice needs attention'}
              </div>
              {voiceState === 'listening' && <div className="meter">{Array.from({ length: 24 }).map((_, i) => <i key={i} style={{ height: `${meter[i]}px` }} />)}</div>}
              <p className={`voice-text ${voiceText ? '' : 'empty'}`}>{voiceText || 'Speak now…'}</p>
              {voiceState === 'error' && (
                <div className="voice-actions">
                  <button type="button" onClick={() => setVoiceState('idle')}>Close</button>
                  <button type="button" className="stop" onClick={startVoice}>Retry</button>
                </div>
              )}
              {voiceState === 'listening' && (
                <div className="voice-actions">
                  <button type="button" className="stop" onClick={() => stopVoice(false)}>Stop</button>
                  <button type="button" className="cancel" onClick={() => stopVoice(true)}>Cancel</button>
                </div>
              )}
            </div>
          )}

            {chatError && (
              <div className="chat-error" role="alert">
                <div className="err-head">⚠ Message not sent</div>
                <p className="err-body">{chatError.message || "Couldn't reach the kitchen. Check your connection and try again."}</p>
                <button type="button" onClick={() => setChatError(null)}>Dismiss</button><button className="err-retry" onClick={() => { setMessages((old) => { const copy=[...old]; const idx=copy.map(m=>m.role+':'+m.text).lastIndexOf('user:'+chatError.retryText); if(idx>=0) copy.splice(idx,1); return copy; }); send(chatError.retryText); }}>Try again</button>
              </div>
            )}
          <div className="chat-dock">
            {showJump && <button type="button" className="jump-latest" onClick={() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); setShowJump(false); }}>Jump to latest</button>}
            {cart?.items?.length > 0 && <button type="button" className="cart-bar" onClick={(e) => openSheet('cart', e)}><span className="cart-icon">🛒</span>
              {cart?.items?.length ? <><span className="cart-count">{cart.items.reduce((n,i)=>n+i.quantity,0)} item{cart.items.reduce((n,i)=>n+i.quantity,0)>1?'s':''}</span><strong>{money(cart.total)}</strong></> : <span className="cart-count">Cart empty</span>}
              <span className="cart-view">View cart ›</span>
            </button>}
            <button type="button" className="more-bar" onClick={(e) => openSheet('more', e)}>More</button>
          <form className="composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
            <button
              type="button"
              className={voiceState === 'listening' ? 'mic listening' : 'mic'} aria-label="Start voice input"
              title={voiceState === 'listening' ? 'Stop voice input' : 'Start voice input'}
              disabled={voiceState === 'listening'} onClick={startVoice}
            >
              {(<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#44403c" strokeWidth="2" strokeLinecap="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 19v3"/></svg>)}
            </button>
            <textarea rows={1} enterKeyHint="send" value={input} placeholder="Ask Genie for food…"
              onChange={(event) => { setInput(event.target.value); event.target.style.height = 'auto'; event.target.style.height = `${Math.min(event.target.scrollHeight, 120)}px`; }}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); } }} />
            {speaking && <button type="button" onClick={() => { window.speechSynthesis.cancel(); setSpeaking(false); }}>Stop voice</button>}
            <button className="primary" disabled={busy || voiceState === 'listening' || !input.trim()} title={!input.trim() ? 'Type a message first' : 'Send'}>{busy ? '…' : '↑'}</button>
          </form>
          </div>
        </div>

        <div className="side-column">
          <CartPanel cart={cart} token={token} onCart={setCart} onSend={send} needsConfirmation={needsConfirmation} confirmationLabel={confirmationLabel} pendingProposal={pendingProposal} />
          <SuggestionsPanel token={token} onSend={send} />
          <GroupPanel token={token} initialCode={initialGroupCode} onCart={setCart} user={user} />
          <ProfilePanel user={user} token={token} onUser={setUser} onCart={setCart} tokenForCart={token} onDeleteAccount={() => { localStorage.removeItem('twiggy_token'); localStorage.removeItem('twiggy_user'); setToken(''); setUser(null); setCart(null); setOrder(null); }} />
          {order && (
            <aside className="card order-panel">
              <h2>Latest order</h2>
              <p><strong>{order.id}</strong> • {order.restaurant?.name}</p>
              <div className="status-pill">{order.status.replaceAll('_', ' ')}</div>
              <p>{order.items.map((item) => `${item.quantity} × ${item.name}`).join(', ')}</p>
              <p>Total {money(order.total)}{['DELIVERED', 'CANCELLED'].includes(order.status) ? '' : ` • ETA ${order.eta_minutes} min`}</p>
              <ol className="order-steps">{['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'].map((step) => <li key={step} className={['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'].indexOf(step) <= ['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'].indexOf(order.status) ? 'done' : ''}>{step.replaceAll('_',' ')}{order.history?.find((h) => h.status === step) ? ` ${new Date(order.history.find((h) => h.status === step).at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})}` : ''}</li>)}</ol>
              {order.can_cancel && <button onClick={async () => {
                try {
                  const data = await api(`/api/orders/${order.id}/cancel`, token, { method: 'POST', body: '{}' });
                  setOrder(data.order);
                } catch (error) { alert(error.message); }
              }}>Cancel order</button>}
            </aside>
          )}
        </div>
      </section>
      {sheet && (
        <>
          <div className="sheet-backdrop" onClick={closeSheet} />
          <div className="sheet" role="dialog" aria-modal="true" aria-label={sheet} ref={sheetRef} tabIndex={-1}>
            <div className="sheet-handle" onTouchStart={(e) => { e.currentTarget.dataset.y = e.touches[0].clientY; }} onTouchEnd={(e) => { if (e.changedTouches[0].clientY - Number(e.currentTarget.dataset.y || 0) > 120) closeSheet(); }} />
            <div className="sheet-head">
              {sheet !== 'more' && sheet !== 'account' && sheet !== 'cart' ? <button className="sheet-back" aria-label="Back" onClick={(e) => openSheet('more', e)}>‹</button> : <span />}
              <strong>{{ cart: 'Your cart', account: 'Account', more: 'More', ideas: 'Ideas', group: 'Group order', order: 'Latest order' }[sheet] || sheet}</strong>
              {['more','account','cart'].includes(sheet) && <button className="sheet-close" aria-label="Close" onClick={closeSheet}>✕</button>}
            </div>
            <div className="sheet-body">
              {sheet === 'cart' && <CartPanel cart={cart} token={token} onCart={setCart} onSend={(t)=>{closeSheet();send(t);}} needsConfirmation={needsConfirmation} confirmationLabel={confirmationLabel} pendingProposal={pendingProposal} />}
              {sheet === 'more' && (
                <div className="more-rows">
                  <button onClick={() => setSheet('ideas')}><span>💡 Ideas for you<small>Meal ideas for your city and weather</small></span><span>›</span></button>
                  <button onClick={() => setSheet('group')}><span>👥 Group order<small>Start or join with a code</small></span><span>›</span></button>
                  <button onClick={() => setSheet('account')}><span>🛡️ Profile & safety rules<small>Diet, allergens, budget</small></span><span>›</span></button>
                  <button onClick={() => setSheet('order')}><span>🛵 Latest order<small>Track or cancel your order</small></span><span>›</span></button>
                </div>
              )}
              {sheet === 'ideas' && <SuggestionsPanel token={token} onSend={(t)=>{closeSheet();send(t);}} />}
              {sheet === 'group' && <GroupPanel token={token} initialCode={initialGroupCode} onCart={setCart} user={user} />}
              {sheet === 'order' && (order ? <aside className="card order-panel"><h2>Latest order</h2><p><strong>{order.id}</strong> • {order.restaurant?.name}</p><div className="status-pill">{order.status.replaceAll('_',' ')}</div><p>{order.items?.map((i) => `${i.quantity} × ${i.name}`).join(', ')}</p><p>Total {money(order.total)}{['DELIVERED','CANCELLED'].includes(order.status) ? '' : ` • ETA ${order.eta_minutes} min`}</p><ol className="order-steps">{['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'].map((step) => <li key={step} className={['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'].indexOf(step) <= ['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'].indexOf(order.status) ? 'done' : ''}>{step.replaceAll('_',' ')}{order.history?.find((h) => h.status === step) ? ` ${new Date(order.history.find((h) => h.status === step).at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})}` : ''}</li>)}</ol>{order.can_cancel && <button onClick={async () => { try { const data = await api(`/api/orders/${order.id}/cancel`, token, { method: 'POST', body: '{}' }); setOrder(data.order); } catch (e) { alert(e.message); } }}>Cancel order</button>}</aside> : <div className="order-empty"><div className="order-empty-icon">🛵</div><strong>No orders yet</strong><p>Your first order will show here with live status.</p><button onClick={() => setSheet(null)}>Browse dishes</button></div>)}
              {sheet === 'account' && (
                <div className="account-sheet">
                  <p><strong>{user.name}</strong><br /><span className="muted">{user.email}</span></p>
                  <ProfilePanel user={user} token={token} onUser={setUser} onCart={setCart} tokenForCart={token} onDeleteAccount={() => { localStorage.removeItem('twiggy_token'); localStorage.removeItem('twiggy_user'); setToken(''); setUser(null); setCart(null); setOrder(null); }} />
                  <button className="danger" onClick={logout}>Log out</button>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </main>
  );
}
