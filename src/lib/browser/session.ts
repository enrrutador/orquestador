import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "fs";
import path from "path";
import type { BrowserContext, Page } from "playwright-core";

// Termux/Android: el Node de Termux reporta process.platform === "android"
// y Playwright solo conoce linux/darwin/win32 al calcular su carpeta de
// registro: sin PLAYWRIGHT_BROWSERS_PATH definido, cualquier lanzamiento
// muere con «Unsupported platform: android» aunque se le pase el ejecutable
// (verificado por reproducción local, 2026-11-14). Se fija una carpeta
// propia dentro de .data antes de que Playwright se importe y la lea.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(
    process.cwd(),
    ".data",
    "ms-playwright"
  );
}
if (!process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS) {
  process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "1";
}

// Diagnóstico (BROWSER_DEBUG=1): Playwright vuelca en la terminal del
// servidor la vida del proceso de Chromium, incluida la línea clave al
// morir: «process did exit: exitCode=…, signal=…». SIGKILL = Android lo
// mató (memoria); SIGSEGV/SIGTRAP/SIGABRT = caída nativa del motor.
if (process.env.BROWSER_DEBUG === "1" && !process.env.DEBUG) {
  process.env.DEBUG = "pw:browser";
}

// Plataforma: en Android (Termux) el navegador usa el conjunto de
// arranque cerrado elegido el 2026-11-22 — modo suave + sin
// aislamiento de sitio por defecto, y entrada liviana — porque el
// Chromium del teléfono muere al levantar procesos nuevos en la
// comprobación de Facebook. Cada pieza se puede apagar explícitamente
// poniendo su variable en "0"; fuera de Android el default no cambia.
export const ES_ANDROID =
  process.platform === "android" || !!process.env.TERMUX_VERSION;

const SUAVE =
  process.env.BROWSER_SUAVE === "1" ||
  (ES_ANDROID && process.env.BROWSER_SUAVE !== "0");

const SIN_AISLAMIENTO =
  process.env.BROWSER_SIN_AISLAMIENTO === "1" ||
  (ES_ANDROID && process.env.BROWSER_SIN_AISLAMIENTO !== "0");

// Primera página que abre el navegador. BROWSER_URL_INICIAL la fija
// el entorno; si no, Android entra por la versión móvil de Facebook
// (m.facebook.com: la superficie liviana donde el flujo del ejecutor
// ya se verificó a mano) y el resto por la principal.
export const URL_INICIAL =
  process.env.BROWSER_URL_INICIAL ||
  (ES_ANDROID ? "https://m.facebook.com/" : "https://www.facebook.com/");

/**
 * Navegador de la app — modalidad 100% navegador.
 *
 * La interacción con Facebook se hace navegando, no por API. El navegador
 * vive en el mismo dispositivo que la app (la PC o el teléfono Android) y
 * su perfil queda guardado en disco: la sesión sobrevive a reinicios.
 *
 * El dueño de la cuenta inicia sesión una vez mirando la pantalla del
 * navegador desde el panel (captura en vivo, toques y texto reenviados).
 * Si Facebook muestra un checkpoint, lo resuelve el dueño; la app no lo toca.
 */

export type BrowserState =
  | "conectado"
  | "login-requerido"
  | "checkpoint"
  | "sin-sesion"
  | "detenido"
  | "no-verificable";

export interface BrowserStatus {
  state: BrowserState;
  detail: string;
  /** true si en este entorno hay un Chromium utilizable. */
  browserAvailable: boolean;
  /** true si existe una sesión guardada en el dispositivo. */
  hasSavedSession: boolean;
  /** true si el navegador está abierto ahora mismo. */
  running: boolean;
  checkedAt: string;
}

export function getStatePath(): string {
  return (
    process.env.BROWSER_STATE_PATH ||
    path.join(process.cwd(), ".data", "browser-state.json")
  );
}

export function getProfileDir(): string {
  return (
    process.env.BROWSER_PROFILE_DIR ||
    path.join(process.cwd(), ".data", "browser-profile")
  );
}

// ============================================================
// Diagnóstico: bitácora de eventos + muestreo de memoria
// ============================================================

export function getDiagPath(): string {
  return path.join(process.cwd(), ".data", "diagnostico.log");
}

export function getChromiumLogPath(): string {
  return path.join(process.cwd(), ".data", "chromium.log");
}

/**
 * Anota un evento en .data/diagnostico.log (una línea JSON por evento).
 * El diagnóstico nunca puede romper la app: todo va envuelto en try.
 */
export function diag(evento: string, datos?: Record<string, unknown>): void {
  try {
    mkdirSync(path.join(process.cwd(), ".data"), { recursive: true });
    appendFileSync(
      getDiagPath(),
      JSON.stringify({ t: new Date().toISOString(), evento, ...datos }) + "\n"
    );
  } catch {
    /* sin bitácora, la app sigue */
  }
}

/**
 * Foto de memoria del momento: RAM disponible del teléfono y consumo de
 * los procesos de Chromium (en Termux son del mismo usuario y /proc se
 * puede leer). Sirve para ver la curva previa a un cierre: si la RAM
 * disponible cae a casi cero antes de morir, lo mata Android (LMK/OOM);
 * si muere con RAM de sobra, la caída es del propio Chromium.
 */
export function sampleMemory(): {
  disponibleMB: number;
  chromiumMB: number;
  procesos: number;
  mayorMB: number;
  tipos: Record<string, number>;
} {
  let disponibleMB = -1;
  try {
    const m = readFileSync("/proc/meminfo", "utf8").match(
      /MemAvailable:\s+(\d+)\s+kB/
    );
    if (m) disponibleMB = Math.round(parseInt(m[1], 10) / 1024);
  } catch {
    /* /proc no disponible en este sistema */
  }
  let totalKB = 0;
  let mayorKB = 0;
  let procesos = 0;
  const tipos: Record<string, number> = {};
  try {
    for (const ent of readdirSync("/proc")) {
      if (!/^\d+$/.test(ent)) continue;
      try {
        const cmd = readFileSync(`/proc/${ent}/cmdline`, "utf8");
        if (!cmd.includes("chromium")) continue;
        const mt = cmd.match(/--type=([a-z-]+)/);
        const tipo = mt
          ? mt[1]
          : cmd.includes("crashpad_handler")
            ? "crashpad"
            : "navegador";
        tipos[tipo] = (tipos[tipo] ?? 0) + 1;
        const vm = readFileSync(`/proc/${ent}/status`, "utf8").match(
          /VmRSS:\s+(\d+)\s+kB/
        );
        if (vm) {
          const kb = parseInt(vm[1], 10);
          totalKB += kb;
          if (kb > mayorKB) mayorKB = kb;
          procesos++;
        }
      } catch {
        /* el proceso murió a mitad de la lectura */
      }
    }
  } catch {
    /* sin /proc */
  }
  return {
    disponibleMB,
    chromiumMB: Math.round(totalKB / 1024),
    procesos,
    mayorMB: Math.round(mayorKB / 1024),
    tipos,
  };
}

function findChromium(): string | null {
  const candidates = [
    process.env.BROWSER_EXECUTABLE_PATH,
    // Termux nativo (Android local): Chromium del repo x11 de Termux.
    // OJO: el ejecutable se llama "chromium-browser", no "chromium".
    "/data/data/com.termux/files/usr/bin/chromium-browser",
    "/data/data/com.termux/files/usr/bin/chromium",
    // Linux / Debian
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    // Windows (PC local)
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Chromium\\Application\\chrome.exe",
    // macOS (PC local)
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].filter(Boolean) as string[];

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

// ============================================================
// Sesión en vivo (singleton del proceso)
// ============================================================

interface LiveSession {
  context: BrowserContext;
  page: Page;
  cdp?: import("playwright-core").CDPSession;
  /**
   * true si el navegador es EXTERNO y visible (Termux:X11): la app se
   * conectó por CDP a una ventana que maneja el usuario con el dedo.
   * En ese modo la app no lo abre ni lo cierra: solo se conecta.
   */
  external?: boolean;
  /** Conexión CDP a soltar al desconectar (solo modo externo). */
  browser?: import("playwright-core").Browser;
  /** Muestreador de memoria del diagnóstico, activo con la sesión. */
  sampler?: ReturnType<typeof setInterval>;
}

const globalRef = globalThis as unknown as {
  __orquestadorBrowser?: {
    live: LiveSession | null;
    /** true cuando el cierre lo pidió el usuario (no reabrir solo). */
    stopRequested: boolean;
    /** Reaperturas automáticas seguidas; frena bucles de cierres. */
    relaunchCount: number;
  };
};
if (!globalRef.__orquestadorBrowser) {
  globalRef.__orquestadorBrowser = {
    live: null,
    stopRequested: false,
    relaunchCount: 0,
  };
}
const store = globalRef.__orquestadorBrowser;

const VIEWPORT = { width: 412, height: 915 };

export function isBrowserRunning(): boolean {
  return store.live !== null;
}

/** Página viva de la sesión (la usa el ejecutor de acciones). */
export function getLivePage(): Page | null {
  return store.live?.page ?? null;
}

export async function startBrowser(manual = true): Promise<BrowserStatus> {
  if (store.live) return getBrowserStatus();
  if (manual) {
    store.stopRequested = false;
    store.relaunchCount = 0;
  }

  // Modo navegador VISIBLE (Termux:X11): si hay una URL de CDP
  // configurada, la app se conecta al Chromium que el usuario abrió en
  // su ventana y maneja con el dedo — sin intermediarios entre su mano
  // y la página. La sesión vive en el perfil de esa ventana.
  const cdpUrl = process.env.BROWSER_CDP_URL;
  if (cdpUrl) {
    try {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.connectOverCDP(cdpUrl);
      const context = browser.contexts()[0];
      const page = context.pages()[0] || (await context.newPage());
      store.live = { context, page, external: true, browser };
      browser.on("disconnected", () => {
        if (store.live?.browser === browser) store.live = null;
      });
      return getBrowserStatus();
    } catch {
      return {
        state: "no-verificable",
        detail:
          "No se encontró el navegador visible. Abrilo primero con scripts/android/navegador-visible.sh y después conectá.",
        browserAvailable: false,
        hasSavedSession: existsSync(getProfileDir()),
        running: false,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  const executable = findChromium();
  if (!executable && !process.env.BROWSER_CDP_URL) {
    return {
      state: "no-verificable",
      detail: "No se encontró Chromium en este dispositivo.",
      browserAvailable: false,
      hasSavedSession: existsSync(getProfileDir()),
      running: false,
      checkedAt: new Date().toISOString(),
    };
  }

  // Limpieza previa en Termux: si una corrida anterior dejó un Chromium
  // huérfano (el servidor se frenó con Ctrl+C y el navegador hijo quedó
  // vivo), ese proceso retiene el perfil y cualquier reapertura muere en
  // silencio. Sin sesión viva propia, cualquier chromium-browser que
  // ande suelto en el teléfono es un huérfano de esta app: se lo baja.
  if (!store.live && (process.env.PREFIX || process.platform === "android")) {
    try {
      const { execFile } = await import("child_process");
      await new Promise<void>((resolve) => {
        execFile("pkill", ["-f", "chromium-browser"], () => resolve());
      });
      await new Promise((r) => setTimeout(r, 600));
    } catch {
      /* sin pkill o sin procesos: se sigue igual */
    }
  }

  // Candado de perfil vencido: cuando Chromium muere de golpe (la página
  // de comprobación de Facebook lo cierra en el teléfono), deja en el
  // perfil los archivos Singleton*, y el próximo lanzamiento aborta con
  // «Failed to create a ProcessSingleton... Aborting now to avoid
  // profile corruption» (exitCode 21, verificado 2026-11-14). Sin sesión
  // viva propia, esos archivos son de un proceso muerto: se borran antes
  // de lanzar para que la app se recupere sola de un cierre brusco.
  if (!store.live) {
    try {
      const { rmSync } = await import("fs");
      for (const name of [
        "SingletonLock",
        "SingletonCookie",
        "SingletonSocket",
      ]) {
        rmSync(path.join(getProfileDir(), name), { force: true });
      }
    } catch {
      /* si no se puede limpiar, el lanzamiento dará su propio error */
    }
  }

  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(getProfileDir(), {
    executablePath: executable || undefined,
    headless: true,
    viewport: VIEWPORT,
    // Escala 1 (no 2): en el teléfono de 32 bits cada captura y cada
    // repintado pesan la cuarta parte, y Chromium aguanta mejor las
    // páginas pesadas de comprobación de Facebook.
    deviceScaleFactor: 1,
    hasTouch: true,
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    // Sin sandbox: en Termux el sandbox de Chromium no puede arrancar;
    // es el modo verificado en el teléfono.
    args: [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      // Modo de memoria baja (BROWSER_LOW_MEMORY=1), para teléfonos de
      // 32 bits con poca RAM: un solo proceso (sin procesos hijos que
      // Android mate por separado con su low-memory-killer), sin zygote
      // y heap de JavaScript acotado. Es el conjunto de flags estándar
      // para Chromium en entornos débiles; se activa por entorno para
      // poder probarlo sin tocar el modo normal.
      ...(process.env.BROWSER_LOW_MEMORY === "1"
        ? [
            "--single-process",
            "--no-zygote",
            "--renderer-process-limit=1",
            "--js-flags=--max-old-space-size=128",
            "--disable-extensions",
            "--mute-audio",
          ]
        : []),
      // Modo sin JIT (BROWSER_JITLESS=1): la comprobación de Facebook
      // corre JavaScript pesadísimo y el JIT de V8 pide memoria
      // ejecutable (RWX), que Android corta en procesos de terminal
      // (W^X/SELinux) y puede matar el render a mitad de la
      // comprobación. Sin JIT todo se interpreta: más lento, pero sin
      // esa vía de cierre. Multiproceso normal (el single-process del
      // modo memoria baja resultó peor: verificado 2026-11-14).
      ...(process.env.BROWSER_JITLESS === "1"
        ? [
            "--jitless",
            "--in-process-gpu",
            "--disable-software-rasterizer",
          ]
        : []),
      // Modo suave (BROWSER_SUAVE=1): la muerte llega ~2 s después de
      // que Chromium levanta un proceso nuevo para la comprobación
      // (el iframe cruzado de la verificación, con aislamiento de
      // sitio). Este modo achica el modelo de procesos — sin zygote
      // (cada hijo arranca limpio), un solo renderizador y agrupado
      // por sitio — para que la comprobación reuse el proceso
      // existente en vez de estrenar uno. Se activa por entorno:
      // se prueba sin recompilar.
      ...(SUAVE
        ? ["--no-zygote", "--renderer-process-limit=1", "--process-per-site"]
        : []),
      // Modo sin aislamiento de sitio (BROWSER_SIN_AISLAMIENTO=1):
      // ruta distinta al modo suave, no otro ajuste del mismo.
      // El modo suave achica el modelo de procesos pero NO apaga el
      // aislamiento de sitio: el iframe de verificación es de otro
      // origen, así que Chromium igual exige un proceso dedicado
      // para él (ni --renderer-process-limit=1 ni --process-per-site
      // lo impiden: el aislamiento manda sobre el límite), y en
      // este Chromium de 32 bits ese nuevo proceso es justo donde
      // muere el navegador ~2 s después. Este flag apaga el
      // aislamiento: el iframe cruzado se renderiza en el proceso
      // del renderer que ya existe y nunca se levanta uno nuevo.
      // Se combina con el modo suave (BROWSER_SUAVE=1) para que el
      // resto del modelo de procesos siga siendo mínimo. OJO de
      // seguridad: sin aislamiento, una página maliciosa podría leer
      // datos de otro origen en el mismo proceso; aquí el navegador
      // solo abre Facebook con la sesión de Fabian, así que el
      // riesgo aceptado es acotado. Se activa por entorno, sin
      // recompilar; el diagnóstico registra si estaba activo.
      ...(SIN_AISLAMIENTO
        ? ["--disable-site-isolation-trials"]
        : []),
      // Con diagnóstico activo, Chromium deja su propio registro en
      // .data/chromium.log (errores nativos, crashpad, GPU). OJO:
      // "--enable-logging=file" NO es válido en la compilación de
      // Termux (verificado 2026-11-15: "Invalid logging destination");
      // quedan --log-file/--log-level, inertes ahí pero válidos en PC.
      ...(process.env.BROWSER_DEBUG === "1"
        ? [`--log-file=${getChromiumLogPath()}`, "--log-level=0"]
        : []),
      // WebGL desactivado: las comprobaciones de Facebook lo usan para
      // huellas del equipo y en este Chromium de 32 bits corre por
      // software (SwiftShader), que es el sospechoso de los cierres
      // repentinos del navegador en plena comprobación (crashpad a los
      // ~85 s en dos corridas seguidas). Sin WebGL esa vía de cierre
      // desaparece; la comprobación sigue cargando.
      "--disable-webgl",
      "--disable-webgl2",
    ],
  });

  const page = context.pages()[0] || (await context.newPage());
  store.live = { context, page };

  // Diagnóstico: eventos de vida/muerte y curva de memoria cada 5 s.
  diag("lanzado", {
    ejecutable: executable,
    jitless: process.env.BROWSER_JITLESS === "1",
    memoriaBaja: process.env.BROWSER_LOW_MEMORY === "1",
    suave: SUAVE,
    sinAislamiento: SIN_AISLAMIENTO,
    debug: process.env.BROWSER_DEBUG === "1",
    ...sampleMemory(),
  });
  page.on("crash", () => {
    diag("pagina-crash", { url: page.url(), ...sampleMemory() });
  });
  store.live.sampler = setInterval(() => {
    try {
      diag("memoria", { url: page.url(), ...sampleMemory() });
    } catch {
      /* el muestreo nunca rompe la sesión */
    }
  }, 5000);

  context.on("close", () => {
    diag("contexto-cerrado", {
      reaperturas: store.relaunchCount,
      ...sampleMemory(),
    });
    if (store.live?.context === context && store.live.sampler) {
      clearInterval(store.live.sampler);
    }
    if (store.live?.context === context) store.live = null;
    // Cierre inesperado (Chromium se cae en el teléfono con las páginas
    // pesadas de comprobación): se reabre solo y vuelve a Facebook. El
    // perfil guarda la sesión, así que retoma donde estaba — incluso a
    // mitad de una comprobación. Con tope para no entrar en bucle.
    if (!store.stopRequested && store.relaunchCount < 6) {
      store.relaunchCount++;
      setTimeout(() => {
        startBrowser(false).catch(() => {});
      }, 1500);
    }
  });

  await page
    .goto(URL_INICIAL, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    })
    .catch(() => {});

  return getBrowserStatus();
}

export async function stopBrowser(): Promise<void> {
  store.stopRequested = true;
  if (!store.live) return;
  const live = store.live;
  store.live = null;
  if (live.external) {
    // Navegador visible del usuario: la app solo se desconecta; la
    // ventana sigue abierta y es de él.
    await live.browser?.close().catch(() => {});
    return;
  }
  await live.context.close().catch(() => {});
}

export async function browserScreenshot(): Promise<Buffer | null> {
  if (!store.live) return null;
  if (store.live.page.isClosed()) {
    // La página murió pero el contexto sigue: se fuerza el cierre para
    // que el manejador reabra el navegador solo.
    const { context } = store.live;
    store.live = null;
    context.close().catch(() => {});
    return null;
  }
  // JPEG calidad 80: mucho más liviano que el PNG para capturar seguido en
  // un teléfono débil, y con nitidez suficiente para leer un captcha
  // (lección de Pulse OS: con calidad baja el captcha no se distinguía).
  return store.live.page
    .screenshot({ type: "jpeg", quality: 80 })
    .catch(() => null);
}

/**
 * Puntero completo (apretar / mover / soltar) sobre la pantalla del
 * navegador, como TOQUE real por CDP (Input.dispatchTouchEvent).
 *
 * Con la emulación móvil activa, los eventos de mouse de Playwright no
 * siempre producen el clic: la página (y los iframes de comprobación de
 * Facebook) esperan toques. El toque por CDP es el mismo evento que
 * genera un dedo y además habilita mantener apretado y arrastrar, que
 * es lo que piden esos desafíos.
 */
export async function browserPointer(
  action: "down" | "move" | "up",
  fx: number,
  fy: number
): Promise<void> {
  if (!store.live) return;
  const live = store.live;
  const x = Math.round(fx * VIEWPORT.width);
  const y = Math.round(fy * VIEWPORT.height);
  try {
    if (!live.cdp) {
      live.cdp = await live.context.newCDPSession(live.page);
    }
    const type =
      action === "down"
        ? "touchStart"
        : action === "move"
          ? "touchMove"
          : "touchEnd";
    await live.cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: action === "up" ? [] : [{ x, y, id: 1 }],
    });
    if (action === "up") {
      await live.page.waitForTimeout(500);
    }
  } catch {
    // Si el toque por CDP falla (o el navegador se cerró a mitad de
    // camino), se intenta con el mouse clásico antes de rendirse.
    try {
      if (action === "down") {
        await live.page.mouse.move(x, y);
        await live.page.mouse.down();
      } else if (action === "move") {
        await live.page.mouse.move(x, y, { steps: 5 });
      } else {
        await live.page.mouse.up();
      }
    } catch {
      /* el navegador se cerró; la reapertura automática se encarga */
    }
  }
}

export async function browserClick(fx: number, fy: number): Promise<void> {
  if (!store.live) return;
  const { page } = store.live;
  const size = await pageSize();
  await page.mouse.click(fx * size.width, fy * size.height);
  await page.waitForTimeout(700);
}

export async function browserType(text: string): Promise<void> {
  if (!store.live) return;
  await store.live.page.keyboard.type(text, { delay: 25 });
}

export async function browserKey(key: string): Promise<void> {
  if (!store.live) return;
  await store.live.page.keyboard.press(key);
  await store.live.page.waitForTimeout(500);
}

export async function browserGoto(url: string): Promise<boolean> {
  if (!store.live) return false;
  try {
    await store.live.page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    return true;
  } catch {
    return false;
  }
}

async function getCdp(): Promise<import("playwright-core").CDPSession | null> {
  if (!store.live) return null;
  if (!store.live.cdp) {
    store.live.cdp = await store.live.context.newCDPSession(store.live.page);
  }
  return store.live.cdp;
}

async function dispatchTouch(
  type: "touchStart" | "touchMove" | "touchEnd",
  x?: number,
  y?: number
): Promise<boolean> {
  const cdp = await getCdp().catch(() => null);
  if (!cdp) return false;
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x: x ?? 0, y: y ?? 0, id: 1 }],
    });
    return true;
  } catch {
    if (store.live) store.live.cdp = undefined;
    return false;
  }
}

/**
 * Toque completo en UNA sola operación: apretar y soltar salen juntos
 * del servidor, sin depender de que el «soltar» del cliente llegue en
 * otra petición (con la pantalla refrescándose, ese segundo evento se
 * perdía y el clic nunca existía). Si el toque por CDP falla, cae al
 * clic de Playwright en el mismo acto.
 */
/**
 * Tamaño REAL de la página. En el navegador lanzado por la app es el
 * viewport fijado; en el navegador externo (visible) viewportSize()
 * viene vacío y hay que medir la ventana misma — asumir 412×915 ahí
 * desplazaba todos los toques (verificado: el botón grande entraba de
 * suerte y la casilla chica erraba por 45 px).
 */
async function pageSize(): Promise<{ width: number; height: number }> {
  const page = store.live?.page;
  if (!page) return VIEWPORT;
  const vs = page.viewportSize();
  if (vs) return vs;
  try {
    const size = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    if (size.width > 0 && size.height > 0) return size;
  } catch {
    /* página en transición: se usa el tamaño por defecto */
  }
  return VIEWPORT;
}

export async function browserTap(fx: number, fy: number): Promise<void> {
  if (!store.live) return;
  const size = await pageSize();
  const x = Math.round(fx * size.width);
  const y = Math.round(fy * size.height);
  const started = await dispatchTouch("touchStart", x, y);
  if (started) {
    await store.live.page.waitForTimeout(90);
    await dispatchTouch("touchEnd");
    await store.live.page.waitForTimeout(500);
    return;
  }
  await store.live.page.mouse.click(x, y).catch(() => {});
}

/**
 * Mantener apretado en un punto, en una sola operación (para las
 * comprobaciones de «mantené presionado»): el servidor sostiene el
 * toque la duración indicada y suelta.
 */
export async function browserHold(
  fx: number,
  fy: number,
  ms = 3500
): Promise<void> {
  if (!store.live) return;
  const size = await pageSize();
  const x = Math.round(fx * size.width);
  const y = Math.round(fy * size.height);
  const started = await dispatchTouch("touchStart", x, y);
  if (started) {
    await store.live.page.waitForTimeout(ms);
    await dispatchTouch("touchEnd");
    await store.live.page.waitForTimeout(500);
    return;
  }
  await store.live.page.mouse.move(x, y).catch(() => {});
  await store.live.page.mouse.down().catch(() => {});
  await store.live.page.waitForTimeout(ms);
  await store.live.page.mouse.up().catch(() => {});
}

// ============================================================
// Estado
// ============================================================

async function liveStatus(): Promise<BrowserStatus> {
  const checkedAt = new Date().toISOString();
  const { context, page } = store.live!;
  const url = page.url();

  const cookies = await context
    .cookies("https://www.facebook.com")
    .catch(() => []);
  const hasUserCookie = cookies.some((c) => c.name === "c_user");

  // Solo URL y cookies: leer el texto completo del cuerpo obligaba a
  // recorrer todo el DOM de la página más pesada de Facebook cada pocos
  // segundos, justo cuando el navegador del teléfono menos resto tiene.
  const checkpoint = url.includes("/checkpoint");

  if (checkpoint) {
    return {
      state: "checkpoint",
      detail:
        "Facebook pidió confirmar que sos una persona real. Resolvelo en la pantalla del navegador.",
      browserAvailable: true,
      hasSavedSession: true,
      running: true,
      checkedAt,
    };
  }

  if (hasUserCookie) {
    return {
      state: "conectado",
      detail: "Sesión activa en Facebook.",
      browserAvailable: true,
      hasSavedSession: true,
      running: true,
      checkedAt,
    };
  }

  return {
    state: "login-requerido",
    detail: "Iniciá sesión en la pantalla del navegador.",
    browserAvailable: true,
    hasSavedSession: existsSync(getProfileDir()),
    running: true,
    checkedAt,
  };
}

export async function getBrowserStatus(): Promise<BrowserStatus> {
  const checkedAt = new Date().toISOString();

  if (store.live) {
    try {
      return await liveStatus();
    } catch {
      // Si la página murió, el singleton se limpia solo por el evento close;
      // mientras tanto se reporta como no verificable.
      return {
        state: "no-verificable",
        detail: "El navegador no respondió.",
        browserAvailable: true,
        hasSavedSession: existsSync(getProfileDir()),
        running: true,
        checkedAt,
      };
    }
  }

  const hasSavedSession =
    existsSync(getProfileDir()) || existsSync(getStatePath());
  const executable = findChromium();

  if (hasSavedSession) {
    return {
      state: "detenido",
      detail: "Hay una sesión guardada. Abrí el navegador para usarla.",
      browserAvailable: Boolean(executable),
      hasSavedSession,
      running: false,
      checkedAt,
    };
  }

  return {
    state: "sin-sesion",
    detail: "Abrí el navegador e iniciá sesión en Facebook una vez.",
    browserAvailable: Boolean(executable),
    hasSavedSession: false,
    running: false,
    checkedAt,
  };
}
