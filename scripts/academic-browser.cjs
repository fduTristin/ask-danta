// Local Web login companion. The parent owns its lifetime through stdin.
// Credentials travel only over private process pipes, never an HTTP response.
const readline = require('node:readline');
const services = {
  undergraduate: 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table',
  postgraduate: 'http://yjsxk.fudan.edu.cn/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do',
  postgraduate_backup: 'http://yjsxktest.fudan.sh.cn/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do',
};

function allowed(url) {
  try {
    const target = new URL(url);
    return ['http:', 'https:'].includes(target.protocol) &&
      (target.hostname.endsWith('.fudan.edu.cn') || target.hostname === 'yjsxktest.fudan.sh.cn');
  } catch { return false; }
}

class AcademicBrowser {
  constructor(launch) {
    this.launch = launch || (() => require('../frontend/node_modules/playwright').chromium.launch({ headless: false, timeout: 15000 }));
  }

  async close() {
    const browser = this.browser;
    this.browser = this.context = this.page = this.system = undefined;
    if (browser) await browser.close().catch(() => {});
  }

  async command({ action, system }) {
    if (action === 'logout') { await this.close(); return { ok: true }; }
    if (!Object.hasOwn(services, system)) return { error: '请选择教务系统。', status: 422 };
    if (action === 'cookies') {
      if (!this.browser?.isConnected() || !this.context || this.system !== system) {
        return { error: '请先打开所选教务系统并完成登录。', status: 401 };
      }
      const cookies = await this.context.cookies(services[system]);
      return { cookies: cookies.map(({ name, value, domain, path, secure }) => ({ name, value, domain, path, secure })) };
    }
    if (action !== 'login') return { error: '操作无效。', status: 422 };
    if (!this.browser?.isConnected()) {
      await this.close();
      try {
        this.browser = await this.launch();
        this.context = await this.browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
        await this.context.route('**/*', route => {
          const request = route.request();
          if (request.isNavigationRequest() && request.frame().parentFrame() === null && !allowed(request.url())) return route.abort();
          return route.fallback();
        });
      } catch {
        await this.close();
        return { error: '无法启动教务登录窗口。请重新运行 python scripts/setup.py 安装浏览器，并在本机桌面环境中使用。', status: 503 };
      }
    }
    if (this.system !== system && this.page && !this.page.isClosed()) await this.page.close();
    if (!this.page || this.page.isClosed()) this.page = await this.context.newPage();
    await this.page.bringToFront();
    try {
      const response = await this.page.goto(services[system], { waitUntil: 'domcontentloaded', timeout: 25000 });
      if (response && !response.ok()) throw new Error();
      this.system = system;
      return { ok: true };
    } catch {
      return { error: '无法打开教务页面，请检查校园网络后重试。', status: 502 };
    }
  }
}

async function main() {
  const browser = new AcademicBrowser();
  const input = readline.createInterface({ input: process.stdin });
  // EOF cleanup must run even while a navigation is pending.
  input.on('close', () => { void browser.close(); });
  try {
    for await (const line of input) {
      let result;
      try { result = await browser.command(JSON.parse(line)); }
      catch { result = { error: '教务登录连接已中断，请重新打开登录窗口。', status: 503 }; }
      process.stdout.write(JSON.stringify(result) + '\n');
    }
  } finally { await browser.close(); }
}

if (require.main === module) main().catch(() => { process.exitCode = 1; });
module.exports = { AcademicBrowser, allowed };
