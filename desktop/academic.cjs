const { BrowserWindow, ipcMain, session } = require('electron');

const services = {
  undergraduate: 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table',
  postgraduate: 'http://yjsxk.fudan.edu.cn/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do',
  postgraduate_backup: 'http://yjsxktest.fudan.sh.cn/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do',
};

function registerAcademic(origin, token, parent) {
  // Non-persistent partition: no university cookies survive an app restart.
  const isolated = session.fromPartition('academic-login');
  isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  isolated.setPermissionCheckHandler(() => false);
  let loginWindow;
  let syncing = false;
  parent.on('closed', () => { if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close(); });
  function validate(event) {
    if (event.sender !== parent.webContents || event.senderFrame !== parent.webContents.mainFrame || new URL(event.senderFrame.url).origin !== origin) throw new Error('请求来源无效。');
  }
  function allowed(url) {
    try {
      const u = new URL(url);
      return ['http:', 'https:'].includes(u.protocol) && (u.hostname.endsWith('.fudan.edu.cn') || u.hostname === 'yjsxktest.fudan.sh.cn');
    } catch { return false; }
  }
  ipcMain.handle('academic:login', async (event, system) => {
    validate(event);
    if (!Object.hasOwn(services, system)) return { error: '请选择教务系统。' };
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
    const current = new BrowserWindow({ parent, width: 1000, height: 780, title: '复旦教务登录', autoHideMenuBar: true,
      webPreferences: { session: isolated, nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    loginWindow = current;
    current.webContents.on('will-navigate', (e, url) => { if (!allowed(url)) e.preventDefault(); });
    current.webContents.on('will-redirect', (e, url) => { if (!allowed(url)) e.preventDefault(); });
    current.webContents.setWindowOpenHandler(({ url }) => {
      if (allowed(url)) void current.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    try { await current.loadURL(services[system]); return { ok: true }; }
    catch { return { error: '无法打开教务页面，请检查校园网络，或切换研究生备用入口。' }; }
  });
  ipcMain.handle('academic:sync', async (event, options) => {
    validate(event);
    if (!options || !Object.hasOwn(services, options.system)) return { error: '请选择教务系统。' };
    if (syncing) return { error: '日程正在同步，请稍候。' };
    syncing = true;
    try {
      const cookies = await isolated.cookies.get({ url: services[options.system] });
      const response = await fetch(`${origin}/api/schedule/sync`, {
        method: 'POST', headers: { 'x-desktop-token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ system: options.system, semester_start: options.semester_start || null, remember_login: options.remember_login === true,
          cookies: cookies.map(({ name, value, domain, path, secure }) => ({ name, value, domain, path, secure })) }),
        signal: AbortSignal.timeout(90000),
      });
      const data = await response.json();
      if (!response.ok) return { error: typeof data.detail === 'string' ? data.detail : '同步失败，请重新登录后重试。', status: response.status };
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
      return { data };
    } catch { return { error: '同步连接中断，请重新加载日程检查结果后重试。' }; }
    finally { syncing = false; }
  });
  ipcMain.handle('academic:logout', async event => {
    validate(event);
    if (syncing) return { error: '请等待同步完成后再退出。' };
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
    await isolated.clearStorageData();
    const response = await fetch(`${origin}/api/schedule/logout`, {
      method: 'POST', headers: { 'x-desktop-token': token, 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!response.ok) return { error: '退出未完成，请重试。' };
    return { ok: true };
  });
}

module.exports = { registerAcademic };
