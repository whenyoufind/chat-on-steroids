(() => {
  const node = id => document.getElementById(id);
  const account = location.search === '?account=1';
  const workerChecks = ['wakePrimeOnWorkerFinish', 'waitForSubAgents', 'recoverAgentTabs', 'archiveWorkerChats', 'autoWorktrees'];
  const efforts = ['pro', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const fields = [
    ['workerFields', 'defaultModel', 'Worker model (blank = Automatic)', 'Модель воркеров (пусто — автоматически)', 'model'],
    ['workerFields', 'defaultReasoning', 'Worker reasoning', 'Режим рассуждения воркеров', 'select', ['', ...efforts]],
    ['workerFields', 'chatsAtOnce', 'Concurrent automatically driven chats (0 = unlimited)', 'Одновременных автоматических чатов (0 — без ограничения)', 'number', 0, 10],
    ['agentFields', 'defaultChatModel', 'Default new chat model (blank = Automatic)', 'Модель нового чата (пусто — автоматически)', 'model'],
    ['agentFields', 'defaultChatReasoning', 'Default new chat reasoning', 'Рассуждение нового чата', 'select', ['', ...efforts]],
    ['agentFields', 'autoContinue', 'Recover silent unfinished turns (Automatic Continue)', 'Восстанавливать незавершённые ответы (Automatic Continue)', 'checkbox'],
    ['agentFields', 'rotateTurnMinutes', 'Start a fresh turn after minutes (0 = off)', 'Начинать новый ход через минут (0 — выкл.)', 'number', 0, 120],
    ['agentFields', 'rotateStopFallback', 'Allow stop-and-continue at a tool result', 'Разрешить остановку и продолжение после результата инструмента', 'checkbox'],
    ['agentFields', 'autoSelectSkills', 'Automatically select matching skills', 'Автоматически подбирать навыки', 'checkbox'],
    ['agentFields', 'planBackend', 'Planning backend', 'Провайдер планирования', 'select', ['chatgpt', 'api']],
    ['goalFields', 'goalBackend', 'Goal backend', 'Провайдер Goal', 'select', ['chatgpt', 'api', 'templates']],
    ['goalFields', 'loopBackend', 'Loop backend', 'Провайдер Loop', 'select', ['chatgpt', 'api']],
    ['goalFields', 'helperModel', 'Goal helper model', 'Модель помощника Goal', 'model'],
    ['goalFields', 'helperReasoning', 'Goal helper reasoning', 'Рассуждение помощника Goal', 'select', efforts],
    ['goalFields', 'reviewerModel', 'Step reviewer (blank = off, same = same model)', 'Модель ревьюера (пусто — выкл., same — та же модель)', 'model']
  ];
  const extraFields = new Map();
  let baseline = null;
  function buildFields(russian) {
    for (const [group, id, en, ru, kind, a, b] of fields) {
      const label = document.createElement('label');
      const name = document.createElement('span');
      name.textContent = russian ? ru : en;
      label.htmlFor = id;
      const field = document.createElement(kind === 'select' ? 'select' : 'input');
      field.id = id;
      if (kind === 'select') {
        for (const value of a) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = value || (russian ? 'Автоматически' : 'Automatic');
          field.append(option);
        }
      } else {
        field.type = kind === 'model' ? 'text' : kind;
        if (kind === 'model') {
          field.maxLength = 80;
          field.setAttribute('list', 'observedModels');
          field.autocomplete = 'off';
          field.spellcheck = false;
          if (id === 'helperModel') field.required = true;
        } else if (kind === 'number') {
          field.min = String(a); field.max = String(b); field.required = true;
        }
      }
      if (kind === 'checkbox') label.append(field, name);
      else label.append(name, field);
      node(group).append(label);
      extraFields.set(id, { field, kind });
    }
  }
  const ui = Object.fromEntries(['status', 'access', 'key', 'grant', 'folder', 'approved', 'empty', 'folders', 'refresh',
    'nodeSettings', 'connectionState', 'maxWorkers', 'globalMaxWorkers', ...workerChecks]
    .map(id => [id, node(id)]));
  const russian = {
    heading: 'Chat On Steroids · Настройки', permissionsLink: 'Открыть разрешения локальных папок в отдельной вкладке',
    accountRefresh: 'Обновить', completionPolicy: 'Headless всегда ждёт делегированных воркеров и пробуждает главного агента по завершении.', keyLabel: 'Выбери локальный файл browser-workspace.key', pathLabel: 'Путь к папке',
    approve: 'Разрешить доступ', foldersHeading: 'Разрешённые папки', refresh: 'Обновить', empty: 'Нет разрешённых папок',
    revoke: 'Отозвать', granted: 'Доступ к папке разрешён', revoked: 'Доступ к папке отозван',
    workspace_request_failed: 'Запрос не выполнен',
    workspace_key_missing: 'Предоставь ключ доступа к локальному CoS', workspace_key_invalid: 'Ключ доступа не подходит',
    workspace_disabled: 'Фоновый CoS недоступен', app_not_found: 'Фоновый CoS недоступен',
    nodeHeading: 'Настройки агента и воркеров', maxWorkersLabel: 'Воркеров на семью (1–8)',
    globalMaxWorkersLabel: 'Общий предел воркеров (0 — без дополнительного предела)',
    wakePrimeLabel: 'Пробуждать главного агента по завершении воркера', waitLabel: 'Ждать субагентов',
    recoverLabel: 'Восстанавливать вкладки воркеров', archiveLabel: 'Архивировать чаты воркеров',
    worktreesLabel: 'Автоматически создавать рабочие деревья для воркеров', saveSettings: 'Сохранить настройки',
    settings_saved: 'Настройки сохранены'
  };
  const english = {
    revoke: 'Revoke', granted: 'Folder access granted', revoked: 'Folder access revoked',
    workspace_request_failed: 'Request failed',
    workspace_key_missing: 'Grant access to the local CoS workspace', workspace_key_invalid: 'The workspace key is invalid',
    workspace_disabled: 'The CoS background app is unavailable', app_not_found: 'The CoS background app is unavailable',
    settings_saved: 'Settings saved'
  };
  const t = key => (document.documentElement.lang === 'ru' ? russian[key] : undefined) ?? english[key] ?? key;
  const showStatus = text => { ui.status.textContent = text; };
  let busy = false;

  function showError(code) {
    const needsKey = code === 'workspace_key_missing' || code === 'workspace_key_invalid';
    ui.access.hidden = account || !needsKey;
    if (needsKey) ui.grant.hidden = true;
    // Keep Refresh available if the app is restarting when the window opens.
    ui.approved.hidden = account || needsKey;
    if (needsKey) ui.nodeSettings.hidden = true;
    showStatus(t(code));
  }

  function render(roots, settings, meta) {
    ui.access.hidden = true;
    ui.grant.hidden = account;
    ui.approved.hidden = account;
    ui.empty.hidden = roots.length !== 0;
    ui.nodeSettings.hidden = !settings;
    if (settings) {
      ui.connectionState.textContent = settings.connectionState;
      ui.maxWorkers.value = String(settings.maxWorkers);
      ui.globalMaxWorkers.value = String(settings.globalMaxWorkers);
      for (const id of workerChecks) ui[id].checked = settings[id] === true;
      baseline = { ...settings };
      for (const [id, { field, kind }] of extraFields) {
        field.disabled = settings[id] === undefined;
        if (kind === 'checkbox') field.checked = settings[id] === true;
        else field.value = settings[id] === undefined ? '' : String(settings[id]);
      }
      node('agentStatus').textContent = meta?.multiAgentEnabled === undefined ? '' :
        (document.documentElement.lang === 'ru' ? 'Multi-agent: ' + (meta.multiAgentEnabled ? 'включён' : 'выключен') :
          'Multi-agent: ' + (meta.multiAgentEnabled ? 'enabled' : 'disabled'));
      node('observedModels').replaceChildren(...(Array.isArray(meta?.models) ? meta.models : []).map(model => {
        const option = document.createElement('option');
        option.value = model.id; option.label = model.label; return option;
      }));
    }
    ui.folders.replaceChildren(...roots.map(({ name, path }) => {
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.dir = 'auto';
      label.textContent = path;
      const alias = document.createElement('small');
      alias.textContent = `/${name}`;
      label.append(alias);
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.textContent = t('revoke');
      revoke.setAttribute('aria-label', `${t('revoke')} /${name}`);
      revoke.addEventListener('click', event => {
        if (event.isTrusted) void run('revoke', { name, path });
      });
      row.append(label, revoke);
      return row;
    }));
  }

  async function run(action, fields = {}) {
    if (busy) return;
    busy = true;
    const controls = [...document.querySelectorAll('button, input, select')];
    for (const control of controls) control.disabled = true;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'workspace_permissions', action, ...fields });
      if (!reply?.ok || !Array.isArray(reply.data?.roots)) {
        showError(reply?.data?.error ?? reply?.error ?? 'workspace_request_failed');
        return;
      }
      render(reply.data.roots, reply.data.nodeSettings, reply.data.agentSettingsMeta);
      if (action === 'approve') ui.folder.value = '';
      showStatus(action === 'list' ? '' : t(action === 'approve' ? 'granted' : action === 'settings' ? 'settings_saved' : 'revoked'));
    } catch { showError('workspace_request_failed'); }
    finally {
      for (const control of controls) control.disabled = false;
      // Headless completion policy is mandatory; the backend also enforces it.
      ui.waitForSubAgents.disabled = true;
      ui.wakePrimeOnWorkerFinish.disabled = true;
      for (const [id, { field }] of extraFields) field.disabled = baseline?.[id] === undefined;
      busy = false;
    }
    if ((action === 'approve' || action === 'revoke') && !ui.grant.hidden) ui.folder.focus();
  }

  ui.key.addEventListener('change', async event => {
    if (!event.isTrusted) return;
    try {
      const file = ui.key.files[0];
      if (!file || file.size > 64) return showError('workspace_key_invalid');
      const key = (await file.text()).trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return showError('workspace_key_invalid');
      await chrome.storage.local.set({ browserWorkspaceKey: key });
      await run('list');
    } catch { showError('workspace_request_failed'); }
    finally { ui.key.value = ''; }
  });
  ui.grant.addEventListener('submit', event => {
    event.preventDefault();
    if (event.isTrusted) void run('approve', { path: ui.folder.value });
  });
  ui.nodeSettings.addEventListener('submit', event => {
    event.preventDefault();
    if (!event.isTrusted || ui.nodeSettings.hidden) return;
    const settings = { maxWorkers: ui.maxWorkers.valueAsNumber, globalMaxWorkers: ui.globalMaxWorkers.valueAsNumber };
    for (const id of workerChecks) settings[id] = ui[id].checked;
    for (const [id, { field, kind }] of extraFields) {
      if (field.disabled) continue;
      settings[id] = kind === 'checkbox' ? field.checked : kind === 'number' ? field.valueAsNumber : field.value.trim();
    }
    const patch = Object.fromEntries(Object.entries(settings).filter(([id, value]) => baseline?.[id] !== value));
    if (!Object.keys(patch).length) return;
    void run('settings', { settings: patch });
  });
  ui.refresh.addEventListener('click', () => void run('list'));
  node('accountRefresh').addEventListener('click', () => void run('list'));
  node('permissionsLink').addEventListener('click', async event => {
    if (!account || !event.isTrusted) return;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'workspace_permissions', action: 'open' });
      if (!result?.ok) showStatus(t(result?.error || 'workspace_request_failed'));
    } catch { showStatus(t('workspace_request_failed')); }
  });
  void (async () => {
    await globalThis.CLF_I18N?.ready;
    if (globalThis.CLF_I18N?.language() === 'ru' || navigator.language.startsWith('ru')) {
      document.documentElement.lang = 'ru';
      document.title = `Chat On Steroids · ${t('heading')}`;
      for (const [id, label] of Object.entries(russian)) if (node(id)) node(id).textContent = label;
    }
    buildFields(document.documentElement.lang === 'ru');
    node('permissionsLinkRow').hidden = !account;
    if (account) {
      ui.access.hidden = true;
      ui.grant.hidden = true;
      ui.approved.hidden = true;
    }
    await run('list');
  })();
})();
