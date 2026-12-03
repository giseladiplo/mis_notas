/*
 * Notas tipo post-it. La API de GitHub sirve para leer y subir el JSON de la
 * rama de datos; el token se mantiene en localStorage y nunca se imprime.
 * El borrador local contiene operaciones pendientes (altas, cambios y bajas),
 * no una copia de las notas descargadas del servidor.
 */
(() => {
  'use strict';

  const CONFIG_KEY = 'postits.github.config.v1';
  const TOKEN_KEY = 'postits.github.token.v1';
  const DRAFT_KEY = 'postits.pending.operations.v1';
  const COLORS = [
    { id: 'yellow', label: 'Amarillo', hex: '#f5df91' },
    { id: 'pink', label: 'Rosa', hex: '#edbfb5' },
    { id: 'blue', label: 'Celeste', hex: '#b8d7e4' },
    { id: 'green', label: 'Verde', hex: '#c4d8a8' },
    { id: 'lilac', label: 'Lila', hex: '#d2c1e4' },
    { id: 'peach', label: 'Durazno', hex: '#edc69c' }
  ];
  const el = Object.fromEntries([
    'new-note','empty-new-note','save-git','status-dot','status-text','readonly-note',
    'config-panel','close-config','config-owner','config-repo','config-branch','config-path',
    'config-token','token-saved','forget-token','save-config','editor','editor-title',
    'close-editor','cancel-edit','note-form','note-id','note-title','note-text','color-options',
    'board','empty-state','note-count','draft-dialog','recover-draft','discard-draft',
    'message-dialog','message-title','message-body','message-actions'
  ].map(id => [id, document.getElementById(id)]));

  let settings = loadJson(CONFIG_KEY, {});
  let token = localStorage.getItem(TOKEN_KEY) || '';
  let serverNotes = [];
  let notes = [];
  let pending = { ops: {} };
  let fileSha = null;
  let fileExists = false;
  let busy = false;

  function loadJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key) || 'null') || fallback; }
    catch { return fallback; }
  }

  function saveStatus(text, kind = '') {
    el['status-text'].textContent = text;
    el['status-dot'].className = `status-dot ${kind}`.trim();
  }

  function hasPending() { return Object.keys(pending.ops || {}).length > 0; }

  function persistDraft() {
    if (hasPending()) localStorage.setItem(DRAFT_KEY, JSON.stringify(pending));
    else localStorage.removeItem(DRAFT_KEY);
    el['save-git'].classList.toggle('has-draft', hasPending());
    if (hasPending()) saveStatus('Cambios guardados en este equipo', 'warn');
    else if (!token) saveStatus('Modo lectura', '');
  }

  function readConfigFromPageUrl() {
    const host = location.hostname.toLowerCase();
    const match = host.match(/^([a-z0-9-]+)\.github\.io$/i);
    if (!match) return {};
    const owner = match[1];
    const pathPart = decodeURIComponent(location.pathname).split('/').filter(Boolean)[0];
    return { owner, repo: pathPart || `${owner}.github.io` };
  }

  function apiUrl() {
    const owner = encodeURIComponent(settings.owner.trim());
    const repo = encodeURIComponent(settings.repo.trim());
    const path = settings.path.trim().replace(/^\/+|\/+$/g, '').split('/').map(encodeURIComponent).join('/');
    const branch = encodeURIComponent(settings.branch.trim());
    return `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${branch}`;
  }

  function requestHeaders(json = false) {
    const headers = { Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (json) headers['Content-Type'] = 'application/json';
    return headers;
  }

  function decodeBase64Utf8(value) {
    // GitHub devuelve base64; TextDecoder interpreta los bytes como UTF-8 para tildes y ñ.
    const binary = atob(value.replace(/\s/g, ''));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
  }

  function encodeBase64Utf8(value) {
    // TextEncoder convierte primero el texto UTF-8; btoa por sí solo no acepta Unicode.
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  async function readFromGithub(forSave = false) {
    if (!settings.owner || !settings.repo || !settings.branch || !settings.path) {
      fileExists = false; fileSha = null; serverNotes = [];
      return false;
    }
    // Las lecturas siempre van a la API, con caché deshabilitada; nunca se lee desde Pages.
    let response;
    try {
      response = await fetch(apiUrl(), { method: 'GET', headers: requestHeaders(), cache: 'no-store' });
    } catch {
      saveStatus('Sin conexión: no se pudieron cargar los datos', 'error');
      return false;
    }
    if (response.status === 404) {
      // El JSON puede no existir hasta la primera subida.
      fileExists = false; fileSha = null; serverNotes = [];
      return true;
    }
    if (!response.ok) {
      await showGithubError(response.status, 'leer', forSave);
      return false;
    }
    try {
      const result = await response.json();
      fileSha = result.sha;
      fileExists = true;
      const decoded = JSON.parse(decodeBase64Utf8(result.content || 'W10='));
      serverNotes = Array.isArray(decoded) ? decoded : (Array.isArray(decoded.notas) ? decoded.notas : []);
      return true;
    } catch {
      saveStatus('El JSON del servidor no tiene un formato válido', 'error');
      return false;
    }
  }

  function applyOperations(base, ops) {
    const map = new Map(base.map(note => [String(note.id), note]));
    for (const [id, operation] of Object.entries(ops || {})) {
      if (operation.type === 'delete') map.delete(id);
      else if (operation.type === 'upsert') map.set(id, operation.note);
    }
    return [...map.values()].sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));
  }

  function noteDate(note) {
    const date = new Date(note.updatedAt || note.createdAt);
    if (Number.isNaN(date.getTime())) return 'Fecha desconocida';
    return `Actualizada ${new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium', timeStyle: 'short' }).format(date)}`;
  }

  function render() {
    el.board.replaceChildren();
    notes.forEach((note, index) => {
      const card = document.createElement('article');
      card.className = `note-card note-${COLORS.some(c => c.id === note.color) ? note.color : 'yellow'}`;
      card.style.setProperty('--tilt', `${(index % 3 - 1) * 0.6}deg`);
      const heading = document.createElement('h2'); heading.className = 'note-title'; heading.textContent = note.title || 'Sin título';
      const body = document.createElement('p'); body.className = 'note-body'; body.textContent = note.text || '';
      const meta = document.createElement('p'); meta.className = 'note-meta'; meta.textContent = noteDate(note);
      const actions = document.createElement('div'); actions.className = 'note-actions';
      const edit = document.createElement('button'); edit.className = 'note-action'; edit.type = 'button'; edit.title = 'Editar nota'; edit.setAttribute('aria-label', `Editar ${note.title || 'nota'}`); edit.textContent = '✎';
      edit.addEventListener('click', () => openEditor(note));
      const remove = document.createElement('button'); remove.className = 'note-action'; remove.type = 'button'; remove.title = 'Borrar nota'; remove.setAttribute('aria-label', `Borrar ${note.title || 'nota'}`); remove.textContent = '×';
      remove.addEventListener('click', () => deleteNote(note));
      actions.append(edit, remove); card.append(actions, heading, body, meta); el.board.append(card);
    });
    el['empty-state'].hidden = notes.length !== 0;
    el['note-count'].textContent = `${notes.length} ${notes.length === 1 ? 'nota' : 'notas'}`;
    el['save-git'].classList.toggle('has-draft', hasPending());
    el['save-git'].disabled = busy;
  }

  function buildColorOptions(selected = 'yellow') {
    el['color-options'].replaceChildren();
    COLORS.forEach((color, index) => {
      const label = document.createElement('label');
      label.className = `color-choice ${color.id === selected ? 'selected' : ''}`;
      label.style.background = color.hex;
      label.title = color.label;
      const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'note-color'; radio.value = color.id; radio.checked = color.id === selected; radio.setAttribute('aria-label', color.label);
      radio.addEventListener('change', () => el['color-options'].querySelectorAll('.color-choice').forEach(item => item.classList.toggle('selected', item.contains(radio))));
      label.append(radio); el['color-options'].append(label);
      if (index === 0) radio.tabIndex = 0;
    });
  }

  function openEditor(note = null) {
    el.editor.hidden = false;
    el['editor-title'].textContent = note ? 'Editar nota' : 'Nueva nota';
    el['note-id'].value = note ? note.id : '';
    el['note-title'].value = note ? note.title : '';
    el['note-text'].value = note ? note.text : '';
    buildColorOptions(note?.color || 'yellow');
    el.editor.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el['note-title'].focus({ preventScroll: true });
  }

  function closeEditor() { el.editor.hidden = true; el['note-form'].reset(); }

  function recordUpsert(note) {
    const id = String(note.id);
    pending.ops[id] = { type: 'upsert', note };
    notes = applyOperations(serverNotes, pending.ops);
    persistDraft(); render();
  }

  function deleteNote(note) {
    const id = String(note.id);
    if (!serverNotes.some(item => String(item.id) === id)) delete pending.ops[id];
    else pending.ops[id] = { type: 'delete' };
    notes = applyOperations(serverNotes, pending.ops);
    persistDraft(); render();
  }

  async function showMessage(title, body, options = {}) {
    el['message-title'].textContent = title;
    el['message-body'].textContent = body;
    const actions = el['message-actions']; actions.replaceChildren();
    if (options.reload) {
      const reload = document.createElement('button'); reload.type = 'button'; reload.className = 'button button-primary'; reload.textContent = 'Recargar desde GitHub';
      reload.addEventListener('click', async () => { el['message-dialog'].close(); await reloadFromServer(); }); actions.append(reload);
    }
    const ok = document.createElement('button'); ok.type = 'submit'; ok.className = 'button button-quiet'; ok.value = 'ok'; ok.textContent = options.reload ? 'Seguir con mi borrador' : 'Entendido'; actions.append(ok);
    el['message-dialog'].showModal();
  }

  async function showGithubError(status, action, duringSave = false) {
    let title, body;
    if (status === 401) { title = 'Token inválido o vencido'; body = 'Revisá el token fine-grained en la configuración. El borrador sigue guardado en este equipo.'; }
    else if (status === 403) { title = 'GitHub no permitió la operación'; body = action === 'leer' && !token ? 'Se alcanzó el límite de lecturas sin token. Probá más tarde o cargá un token.' : 'El token puede no tener permiso Contents: Read and write, o el repositorio puede no estar incluido. El borrador se conserva.'; }
    else if (status === 404) { title = 'No se encontró el repositorio o la ruta'; body = 'Revisá el usuario, el repositorio, la rama y la ruta del JSON en la configuración. El borrador se conserva.'; }
    else if (status === 409) { title = 'El archivo cambió en GitHub'; body = 'No se sobrescribió nada. Podés recargar los datos del servidor y luego revisar tu borrador antes de volver a guardar.'; }
    else { title = `No se pudo ${action === 'leer' ? 'leer' : 'guardar'} en GitHub`; body = `GitHub respondió ${status}. Revisá la configuración y volvé a intentar; el borrador se conserva.`; }
    saveStatus(title, 'error');
    await showMessage(title, body, { reload: status === 409 });
    // La configuración se abre solo si el fallo ocurrió al intentar guardar.
    if (duringSave) openConfigAfterSave();
  }

  async function reloadFromServer() {
    const ok = await readFromGithub();
    if (ok) {
      // Recargar significa actualizar la base remota; las operaciones locales se mantienen para que nada se pierda.
      notes = applyOperations(serverNotes, pending.ops); render();
      if (hasPending()) saveStatus('Borrador conservado; revisá los cambios antes de subir', 'warn');
      else saveStatus('Datos recargados desde GitHub', 'good');
    }
  }

  function saveSettings() {
    settings = {
      owner: el['config-owner'].value.trim(), repo: el['config-repo'].value.trim(),
      branch: el['config-branch'].value.trim() || 'data', path: el['config-path'].value.trim() || 'data/datos.json'
    };
    if (!settings.owner || !settings.repo || !settings.branch || !settings.path) {
      saveStatus('Completá usuario, repositorio, rama y ruta', 'error'); return false;
    }
    localStorage.setItem(CONFIG_KEY, JSON.stringify(settings));
    const enteredToken = el['config-token'].value.trim();
    if (enteredToken) { token = enteredToken; localStorage.setItem(TOKEN_KEY, token); el['config-token'].value = ''; }
    el['token-saved'].hidden = !token;
    return true;
  }

  async function openConfigAfterSave() {
    const inferred = readConfigFromPageUrl();
    settings = { owner: settings.owner || inferred.owner || '', repo: settings.repo || inferred.repo || '', branch: settings.branch || 'data', path: settings.path || 'data/datos.json' };
    el['config-owner'].value = settings.owner;
    el['config-repo'].value = settings.repo;
    el['config-branch'].value = settings.branch;
    el['config-path'].value = settings.path;
    el['token-saved'].hidden = !token;
    el['config-panel'].hidden = false;
    el['config-panel'].scrollIntoView({ behavior: 'smooth', block: 'center' });
    el['config-owner'].focus({ preventScroll: true });
  }

  function validateSettingsForSave() {
    const inferred = readConfigFromPageUrl();
    settings.owner ||= inferred.owner;
    settings.repo ||= inferred.repo;
    settings.branch ||= 'data'; settings.path ||= 'data/datos.json';
    if (!settings.owner || !settings.repo || !settings.branch || !settings.path || !token) return false;
    return true;
  }

  async function saveToGithub() {
    if (busy) return;
    if (!hasPending()) { saveStatus('No hay cambios pendientes para subir', ''); return; }
    if (!validateSettingsForSave()) { await openConfigAfterSave(); return; }
    // Cada subida refresca el SHA justo antes del PUT, para evitar pisar una versión ajena.
    const readOk = await readFromGithub(true);
    if (!readOk) {
      if (!settings.owner || !settings.repo) await openConfigAfterSave();
      return;
    }
    const finalNotes = applyOperations(serverNotes, pending.ops);
    busy = true; render(); saveStatus('Subiendo…', 'warn');
    const now = new Date();
    const timestamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).replace(',', '');
    const payload = { message: `Actualización de datos – ${timestamp}`, content: encodeBase64Utf8(JSON.stringify(finalNotes, null, 2)), branch: settings.branch };
    // GitHub exige el SHA actual para actualizar un archivo; al crear el archivo por primera vez no se envía.
    if (fileExists && fileSha) payload.sha = fileSha;
    try {
      const response = await fetch(apiUrl(), { method: 'PUT', headers: requestHeaders(true), cache: 'no-store', body: JSON.stringify(payload) });
      if (!response.ok) { await showGithubError(response.status, 'subir', true); return; }
      const result = await response.json();
      fileSha = result.content?.sha || null; fileExists = true; serverNotes = finalNotes;
      pending = { ops: {} }; localStorage.removeItem(DRAFT_KEY);
      notes = serverNotes; render();
      const uploadedAt = new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
      saveStatus(`Subido a las ${uploadedAt}`, 'good'); el['readonly-note'].hidden = true;
    } catch {
      saveStatus('Sin conexión: no se pudo subir. El borrador sigue guardado', 'error');
      await showMessage('Sin conexión', 'No se pudo conectar con GitHub. Tu borrador sigue guardado en este equipo.');
    } finally { busy = false; render(); }
  }

  async function initialize() {
    const inferred = readConfigFromPageUrl();
    settings = { owner: settings.owner || inferred.owner || '', repo: settings.repo || inferred.repo || '', branch: settings.branch || 'data', path: settings.path || 'data/datos.json' };
    const loadedSettings = loadJson(CONFIG_KEY, {});
    settings = { ...settings, ...loadedSettings };
    if (!token) el['readonly-note'].hidden = false;
    const hasDraft = !!localStorage.getItem(DRAFT_KEY);
    const readOk = await readFromGithub();
    pending = hasDraft ? loadJson(DRAFT_KEY, { ops: {} }) : { ops: {} };
    if (!readOk && !settings.owner) saveStatus('Configuración pendiente: usá Guardar (git) para conectarla', '');
    if (hasDraft) {
      notes = serverNotes;
      render(); el['draft-dialog'].showModal();
    } else {
      notes = serverNotes;
      render();
      if (!token) { el['readonly-note'].hidden = false; if (readOk) saveStatus('Modo lectura', ''); }
      else if (readOk) saveStatus('Datos cargados desde GitHub', 'good');
    }
  }

  el['new-note'].addEventListener('click', () => openEditor());
  el['empty-new-note'].addEventListener('click', () => openEditor());
  el['close-editor'].addEventListener('click', closeEditor);
  el['cancel-edit'].addEventListener('click', closeEditor);
  el['close-config'].addEventListener('click', () => { el['config-panel'].hidden = true; });
  el['save-git'].addEventListener('click', saveToGithub);
  el['save-config'].addEventListener('click', async () => {
    if (!saveSettings()) return;
    el['config-panel'].hidden = true;
    saveStatus(token ? 'Conectando con GitHub…' : 'Modo lectura', token ? '' : '');
    if (!token) { el['readonly-note'].hidden = false; return; }
    const ok = await readFromGithub();
    if (ok) { notes = applyOperations(serverNotes, pending.ops); render(); saveStatus('Configuración guardada', 'good'); }
  });
  el['forget-token'].addEventListener('click', () => {
    localStorage.removeItem(TOKEN_KEY); token = ''; el['config-token'].value = ''; el['token-saved'].hidden = true;
    el['readonly-note'].hidden = false; saveStatus('Token olvidado. Modo lectura', '');
  });
  el['note-form'].addEventListener('submit', event => {
    event.preventDefault();
    const prior = notes.find(note => String(note.id) === el['note-id'].value);
    const now = new Date().toISOString();
    const color = el['color-options'].querySelector('input[name="note-color"]:checked')?.value || 'yellow';
    const note = { id: prior?.id || (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`), title: el['note-title'].value.trim(), text: el['note-text'].value.trim(), color, createdAt: prior?.createdAt || now, updatedAt: now };
    recordUpsert(note); closeEditor();
  });
  el['recover-draft'].addEventListener('click', () => { pending = loadJson(DRAFT_KEY, { ops: {} }); notes = applyOperations(serverNotes, pending.ops); render(); saveStatus('Cambios guardados en este equipo', 'warn'); });
  el['discard-draft'].addEventListener('click', () => { pending = { ops: {} }; localStorage.removeItem(DRAFT_KEY); notes = serverNotes; render(); if (!token) saveStatus('Modo lectura', ''); });

  window.addEventListener('beforeunload', event => {
    if (hasPending()) { event.preventDefault(); event.returnValue = ''; }
  });
  initialize();
})();
