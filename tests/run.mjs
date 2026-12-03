// C.T 회귀 테스트
// 실행: node tests/run.mjs            (모든 테스트)
//       node tests/run.mjs 백업        (이름에 "백업"이 들어간 테스트만)
//
// 외부 라이브러리 없이 Node(22 이상)와 헤드리스 Chromium만 쓴다.
// - Chromium 위치: 환경변수 CHROME_PATH, 없으면 ~/.cache/ms-playwright 안에서 찾는다.
// - 앱 파일은 이 스크립트가 띄우는 임시 로컬 서버(127.0.0.1)로 연다.
// - 브라우저 프로필은 임시 폴더라서 실제로 쓰는 기록(localStorage)과 섞이지 않는다.
// - 화면 사진은 tests/output/ 에 저장한다 (git에 올리지 않음).

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "tests", "output");
const PHONE = { width: 390, height: 844 };
const PAGES = ["index.html", "calendar.html", "review.html", "diary.html"];

// ---------- 준비: Chromium 찾기 ----------
function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const base = path.join(os.homedir(), ".cache", "ms-playwright");
  if (!fs.existsSync(base)) return null;
  const candidates = [];
  for (const dir of fs.readdirSync(base)) {
    const full = path.join(base, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const sub of fs.readdirSync(full)) {
      for (const exe of ["chrome-headless-shell", "chrome"]) {
        const p = path.join(full, sub, exe);
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  }
  return candidates.sort().pop() || null;
}

// ---------- 준비: 정적 파일 서버 ----------
function startServer() {
  const types = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".json": "application/json", ".js": "text/javascript",
    ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml" };
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0]);
    const file = path.join(ROOT, url === "/" ? "index.html" : url);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------- 준비: 브라우저와 DevTools 연결 ----------
async function startBrowser(chrome) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ct-test-"));
  const proc = spawn(chrome, [
    "--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  if (!fs.existsSync(portFile)) throw new Error("브라우저가 켜지지 않았습니다.");
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

  let seq = 0;
  const waiting = new Map();
  const listeners = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    else if (msg.method) listeners.forEach((fn) => fn(msg));
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const close = () => {
    try { ws.close(); } catch (e) {}
    proc.kill();
    setTimeout(() => fs.rmSync(profile, { recursive: true, force: true }), 500);
  };
  return { send, on: (fn) => listeners.push(fn), close };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 테스트에서 쓰는 도구 ----------
function makeTools(browser, base, server) {
  const errors = [];
  browser.on((msg) => {
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      errors.push((d.exception && d.exception.description) || d.text);
    }
    // alert/confirm 창은 기본으로 "확인"을 누른다. 테스트에서 window.confirm을 바꿔 다르게 할 수 있다
    if (msg.method === "Page.javascriptDialogOpening") {
      browser.send("Page.handleJavaScriptDialog", { accept: true });
    }
  });

  const ev = async (expr) => {
    const r = await browser.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error("페이지 안 코드 오류: " + ((d.exception && d.exception.description) || d.text));
    }
    return r.result.result.value;
  };
  const go = async (page) => {
    await browser.send("Page.navigate", { url: base + page });
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      try { if (await ev("document.readyState") === "complete") break; } catch (e) {}
    }
    await sleep(150);
  };
  const shot = async (name) => {
    fs.mkdirSync(OUT, { recursive: true });
    const r = await browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    const file = path.join(OUT, name + ".png");
    fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
    return file;
  };
  const resize = (w, h) => browser.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 });
  const reset = async () => { await go("index.html"); await ev("localStorage.clear(); 1"); errors.length = 0; };
  const setData = (obj) => ev(`(() => { const o = ${JSON.stringify(obj)};
    for (const [k, v] of Object.entries(o)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v)); return 1; })()`);
  const getData = (key) => ev(`(() => { const v = localStorage.getItem(${JSON.stringify(key)}); try { return JSON.parse(v); } catch (e) { return v; } })()`);
  // 테스트 서버를 잠시 꺼서 인터넷이 끊긴 상황을 만든다
  const port = server.address().port;
  const serverOff = () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); });
  const serverOn = () => new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { ev, go, shot, resize, reset, setData, getData, errors, send: browser.send, on: browser.on, serverOff, serverOn };
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}\n      기대: ${e}\n      실제: ${a}`);
}

// 현지 시간 날짜 문자열
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todo = (o) => ({ id: 1, text: "할일", date: null, startTime: null, endTime: null, done: false,
  seriesId: null, seriesDate: null, canceled: false, alarmBefore: null, ...o });

// ---------- 테스트 목록 ----------
// 새 기능을 만들거나 버그를 고치면 여기에 테스트를 더한다.
const tests = [
  ["공통: 네 페이지가 오류 없이 열리고 메뉴가 같다", async (t) => {
    await t.reset();
    for (const page of PAGES) {
      await t.go(page);
      const nav = await t.ev(`[...document.querySelectorAll("nav.topnav a")].map(a => a.textContent.trim()).join("|")`);
      eq(nav, "홈|캘린더|하루 마무리|일기", `${page} 메뉴`);
      const current = await t.ev(`document.querySelector('nav.topnav a[aria-current="page"]')?.getAttribute("href")`);
      eq(current, page, `${page} 현재 페이지 표시`);
    }
    eq(t.errors, [], "자바스크립트 오류");
  }],

  ["공통: 휴대폰 폭에서 가로 스크롤이 없다", async (t) => {
    await t.reset();
    await t.setData({ calendarTodos: [todo({ id: 1, text: "아주 긴 할일 제목이 들어가도 화면 밖으로 나가지 않아야 합니다 ".repeat(3), date: ymd(new Date()), startTime: "09:00" })] });
    for (const page of PAGES) {
      await t.go(page);
      const over = await t.ev("document.documentElement.scrollWidth - document.documentElement.clientWidth");
      assert(over <= 1, `${page}: 가로로 ${over}px 넘칩니다`);
      await t.shot("phone-" + page.replace(".html", ""));
    }
    await t.go("calendar.html");
    await t.ev(`document.getElementById("viewMonth").click(); 1`);
    const over = await t.ev("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    assert(over <= 1, `월간 보기: 가로로 ${over}px 넘칩니다`);
    await t.shot("phone-calendar-month");
    await t.ev(`document.getElementById("viewWeek").click(); 1`);
  }],

  ["캘린더: 예전 todos 데이터를 일정 미정으로 옮기고 원래 키는 남긴다", async (t) => {
    await t.reset();
    await t.setData({ todos: [{ id: 7, text: "옛 할일", done: true }] });
    await t.go("calendar.html");
    const list = await t.getData("calendarTodos");
    eq(list.map((x) => [x.id, x.text, x.date, x.done, x.seriesId, x.canceled, x.alarmBefore]),
      [[7, "옛 할일", null, true, null, false, null]], "옮긴 할일");
    assert(await t.getData("todos"), "예전 todos 키가 지워졌습니다");
  }],

  ["캘린더: 할일 추가 창으로 저장하고, 끝이 시작보다 빠르면 막는다", async (t) => {
    await t.reset();
    await t.go("calendar.html");
    await t.ev(`document.querySelector(".column .add").click(); 1`);
    eq(await t.ev(`document.getElementById("dialog").open`), true, "추가 창이 열려야 함");
    await t.ev(`(() => { const $ = (i) => document.getElementById(i);
      $("fText").value = "시험 할일";
      $("fStartTbd").checked = false; $("fStartTbd").dispatchEvent(new Event("change"));
      $("fEndTbd").checked = false; $("fEndTbd").dispatchEvent(new Event("change"));
      $("fStart").value = "10:00"; $("fEnd").value = "09:00";
      $("form").requestSubmit(); return 1; })()`);
    eq(await t.ev(`document.getElementById("error").hidden`), false, "끝 < 시작이면 안내가 보여야 함");
    eq((await t.getData("calendarTodos")) || [], [], "잘못된 시간은 저장되면 안 됨");
    await t.ev(`document.getElementById("fEnd").value = "11:00"; document.getElementById("form").requestSubmit(); 1`);
    const list = await t.getData("calendarTodos");
    eq(list.map((x) => [x.text, x.startTime, x.endTime]), [["시험 할일", "10:00", "11:00"]], "저장된 할일");
    eq(t.errors, [], "자바스크립트 오류");
  }],

  ["캘린더: 반복 날짜 계산 (격주, 기준 주 anchor)", async (t) => {
    await t.reset();
    await t.go("calendar.html");
    eq(await t.ev(`repeatDates("2026-12-07", "2026-12-31", [0], 2)`), ["2026-12-07", "2026-12-21"], "격주 월요일");
    eq(await t.ev(`repeatDates("2026-11-23", "2026-12-31", [0], 2, "2026-12-07")`),
      ["2026-11-23", "2026-12-07", "2026-12-21"], "시작일을 앞당겨도 격주 순서 유지");
    eq(await t.ev(`repeatDates("2026-11-30", "2026-12-13", [0, 2], 1)`),
      ["2026-11-30", "2026-12-02", "2026-12-07", "2026-12-09"], "매주 월·수");
    eq(await t.ev(`repeatDates("2026-01-01", "2029-12-31", [0], 1)`), null, "3년 넘으면 null");
  }],

  ["백업: 파일 만들기 형식", async (t) => {
    await t.reset();
    await t.setData({ calendarTodos: [todo({ id: 1 })], dailyReviews: { "2026-11-30": { highlight: "a", updatedAt: 1 } }, calendarView: "month" });
    await t.go("index.html");
    const bk = await t.ev(`buildBackup(new Date())`);
    eq([bk.app, bk.version, Object.keys(bk.data).sort()], ["C.T", 1, ["calendarTodos", "calendarView", "dailyReviews"]], "백업 내용");
    eq(bk.data.calendarView, "month", "보기 설정은 글자 그대로");
  }],

  ["백업: 합치기 (할일은 없는 것만, 마무리·일기는 최신 쪽)", async (t) => {
    await t.reset();
    await t.setData({
      calendarTodos: [todo({ id: 1, text: "지금" }), todo({ id: 3, text: "c" })],
      dailyReviews: { "2026-11-30": { highlight: "지금 최신", updatedAt: 200 } },
      diaryEntries: { "2026-11-30": { title: "지금 옛것", body: "", updatedAt: 100 }, "2026-11-29": { title: "지금만", body: "", updatedAt: 1 } },
      calendarView: "month",
    });
    await t.go("index.html");
    const file = { app: "C.T", version: 1, exportedAt: "2026-11-30 21:00", data: {
      calendarTodos: [{ id: 1, text: "백업" }, { id: 4, text: "d" }, { bad: true }],
      dailyReviews: { "2026-11-30": { highlight: "백업 옛것", updatedAt: 150 }, "2026-11-28": { highlight: "백업만", updatedAt: 5 }, "잘못된키": {} },
      diaryEntries: { "2026-11-30": { title: "백업 최신", body: "", updatedAt: 300 } },
      calendarView: "week",
    } };
    await t.ev(`mergeBackup(parseBackup(${JSON.stringify(JSON.stringify(file))}).data)`);
    eq((await t.getData("calendarTodos")).map((x) => `${x.id}:${x.text}`), ["1:지금", "3:c", "4:d"], "할일");
    eq(Object.keys(await t.getData("dailyReviews")).sort(), ["2026-11-28", "2026-11-30"], "마무리 날짜");
    eq((await t.getData("dailyReviews"))["2026-11-30"].highlight, "지금 최신", "마무리는 최신 쪽");
    eq((await t.getData("diaryEntries"))["2026-11-30"].title, "백업 최신", "일기는 최신 쪽");
    eq((await t.getData("diaryEntries"))["2026-11-29"].title, "지금만", "지금만 있는 일기 유지");
    eq(await t.getData("calendarView"), "month", "보기 설정은 지금 것 유지");
  }],

  ["백업: 덮어쓰기와 잘못된 파일 거르기", async (t) => {
    await t.reset();
    await t.setData({ calendarTodos: [todo({ id: 1 }), todo({ id: 2 })], diaryEntries: { "2026-11-30": { title: "x", updatedAt: 1 } }, todos: [{ id: 9, text: "옛" }] });
    await t.go("index.html");
    const file = { app: "C.T", version: 1, data: { calendarTodos: [{ id: 5, text: "백업" }] } };
    await t.ev(`overwriteBackup(parseBackup(${JSON.stringify(JSON.stringify(file))}).data)`);
    eq((await t.getData("calendarTodos")).map((x) => x.id), [5], "할일이 백업 내용으로");
    eq(await t.getData("diaryEntries"), null, "백업에 없는 일기는 지워짐");
    assert(await t.getData("todos"), "예전 todos 키는 건드리지 않아야 함");
    for (const [text, expect] of [["{", "읽을 수 없습니다"], [`{"app":"X","data":{}}`, "C.T 백업 파일이 아닙니다"], [`{"app":"C.T","version":2,"data":{}}`, "더 새 버전"]]) {
      const msg = await t.ev(`(() => { try { parseBackup(${JSON.stringify(text)}); return "통과됨"; } catch (e) { return e.message; } })()`);
      assert(msg.includes(expect), `잘못된 파일 ${text}: "${msg}"`);
    }
  }],

  ["백업: 예전 todos만 있을 때 합치면 옛 할일도 함께 옮긴다", async (t) => {
    await t.reset();
    await t.setData({ todos: [{ id: 9, text: "옛 할일", done: false }] });
    await t.go("index.html");
    await t.ev(`mergeBackup({ calendarTodos: [] })`);
    eq((await t.getData("calendarTodos")).map((x) => [x.id, x.date]), [[9, null]], "옛 할일");
  }],

  ["백업: 메인 백업 창과 빨간 점", async (t) => {
    await t.reset();
    await t.go("index.html");
    eq(await t.ev(`document.getElementById("openBackup").classList.contains("due")`), true, "백업한 적 없으면 빨간 점");
    await t.ev(`document.getElementById("openBackup").click(); 1`);
    eq(await t.ev(`document.getElementById("backupDrawer").open`), true, "백업 창 열림");
    await sleep(400); // 오른쪽에서 밀려 나오는 움직임(0.2초)이 끝난 뒤 찍는다
    await t.shot("backup-drawer");
    await t.setData({ lastBackupAt: String(Date.now()) });
    await t.go("index.html");
    eq(await t.ev(`document.getElementById("openBackup").classList.contains("due")`), false, "오늘 백업했으면 점 없음");
    eq(t.errors, [], "자바스크립트 오류");
  }],

  ["알람: 확인 창 하나에서 보내고, 백업이 오래됐을 때만 백업하고 보내기를 보여준다", async (t) => {
    await t.reset();
    const at = new Date(Date.now() + 3 * 3600000);
    await t.setData({ calendarTodos: [todo({ id: 5, text: "회의", date: ymd(at), startTime: `${pad(at.getHours())}:${pad(at.getMinutes())}`, alarmBefore: 60 })] });
    await t.go("calendar.html");
    // 브라우저 기본 확인 창(confirm)을 쓰면 안 된다
    await t.ev(`window.__confirmCalls = 0; window.confirm = () => { window.__confirmCalls++; return true; }; document.getElementById("sendAlarms").click(); 1`);
    eq(await t.ev(`window.__confirmCalls`), 0, "기본 확인 창을 쓰지 않음");
    eq(await t.ev(`document.getElementById("alarmSend").open`), true, "알람 확인 창이 열림");
    eq(await t.ev(`document.getElementById("alarmList").textContent.includes("회의")`), true, "보낼 알람 목록이 보임");
    eq(await t.ev(`[document.getElementById("alarmBackupNote").hidden, document.getElementById("backupThenAlarm").hidden, document.getElementById("alarmOnly").textContent]`),
      [false, false, "알람만 보내기"], "백업한 적 없으면 같은 창에 백업 안내와 백업하고 보내기");
    await t.shot("alarm-send-backup-due");
    await t.ev(`document.getElementById("alarmCancel").click(); 1`);
    eq(await t.ev(`document.getElementById("alarmSend").open`), false, "취소하면 창이 닫힘");

    await t.setData({ lastBackupAt: String(Date.now() - 3 * 86400000) });
    await t.go("calendar.html");
    await t.ev(`document.getElementById("sendAlarms").click(); 1`);
    eq(await t.ev(`[document.getElementById("alarmSend").open, document.getElementById("alarmBackupNote").hidden, document.getElementById("backupThenAlarm").hidden, document.getElementById("alarmOnly").textContent]`),
      [true, true, true, "보내기"], "3일 전에 백업했으면 보내기만");
    await t.shot("alarm-send");
    eq(t.errors, [], "자바스크립트 오류");
  }],

  ["알람: 취소하거나 Esc로 닫으면 아무것도 보내지 않고, 보내기는 정해진 형식으로 단축어에 넘긴다", async (t) => {
    await t.reset();
    const at = new Date(Date.now() + 3 * 3600000);
    const start = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
    const ring = new Date(at.getTime() - 60 * 60000);
    // 제목 안의 | 와 줄바꿈은 공백으로 바뀌어야 한다
    await t.setData({ lastBackupAt: String(Date.now()), calendarTodos: [
      todo({ id: 5, text: "회의|준비\n자료", date: ymd(at), startTime: start, alarmBefore: 60 }),
      todo({ id: 6, text: "끝난 일", date: ymd(at), startTime: start, alarmBefore: 0, done: true }),
      todo({ id: 7, text: "취소된 일", date: ymd(at), startTime: start, alarmBefore: 0, canceled: true }),
      todo({ id: 8, text: "먼 일", date: ymd(new Date(Date.now() + 3 * 86400000)), startTime: "09:00", alarmBefore: 0 }),
    ] });
    await t.go("calendar.html");
    // 단축어 주소로 가는 것과 클립보드 복사를 모두 기록한다
    const navs = [];
    t.on((msg) => {
      if (msg.method === "Page.frameRequestedNavigation" || msg.method === "Page.frameScheduledNavigation" || msg.method === "Page.frameStartedNavigating") {
        if (String(msg.params.url).startsWith("shortcuts:")) navs.push(msg.params.url);
      }
    });
    const hook = `window.__clip = []; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (s) => { window.__clip.push(s); return Promise.resolve(); } } }); 1`;
    await t.ev(hook);

    // 1) 취소 버튼
    await t.ev(`document.getElementById("sendAlarms").click(); 1`);
    eq(await t.ev(`["회의", "끝난 일", "취소된 일", "먼 일"].map((w) => document.getElementById("alarmList").textContent.includes(w))`),
      [true, false, false, false], "완료·취소·24시간 밖 알람은 목록에서 빠짐");
    await t.ev(`document.getElementById("alarmCancel").click(); 1`);
    await sleep(300);
    eq([await t.ev(`window.__clip`), navs.length], [[], 0], "취소하면 클립보드·단축어 모두 보내지 않음");

    // 2) Esc 키로 닫기
    await t.ev(`document.getElementById("sendAlarms").click(); 1`);
    for (const type of ["keyDown", "keyUp"]) {
      await t.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
    await sleep(300);
    eq(await t.ev(`document.getElementById("alarmSend").open`), false, "Esc로 창이 닫힘");
    // 닫은 뒤 버튼을 다시 눌러도(창 밖에서 보내기 버튼이 눌리는 일) 예전 알람이 남아 있으면 안 된다
    await t.ev(`document.getElementById("alarmOnly").click(); 1`);
    await sleep(300);
    eq([await t.ev(`window.__clip`), navs.length], [[], 0], "Esc로 닫으면 보내지 않음");

    // 3) 보내기
    await t.ev(`document.getElementById("sendAlarms").click(); 1`);
    eq(await t.ev(`document.getElementById("alarmOnly").textContent`), "보내기", "최근 백업이면 보내기 버튼");
    await t.ev(`document.getElementById("alarmOnly").click(); 1`);
    await sleep(500);
    const want = `${ymd(ring)} ${pad(ring.getHours())}:${pad(ring.getMinutes())}|회의 준비 자료 (${start} 시작)`;
    const clip = (await t.ev(`window.__clip`).catch(() => null)) || [];
    eq(clip, [want], "클립보드에 복사된 알람 글");
    if (navs.length) {
      const u = new URL(navs[0]);
      eq([u.searchParams.get("name"), u.searchParams.get("input"), u.searchParams.get("text")], ["할일 알람", "text", want], "단축어 주소");
    } else {
      console.log("      (참고: 테스트 브라우저가 shortcuts:// 이동 이벤트를 보내지 않아 주소는 확인하지 못함)");
    }
  }],

  ["알람: 백업이 7일 넘었을 때 알람만 보내기는 백업 없이 보낸다", async (t) => {
    await t.reset();
    const at = new Date(Date.now() + 2 * 3600000);
    const old = String(Date.now() - 8 * 86400000);
    await t.setData({ lastBackupAt: old, calendarTodos: [todo({ id: 5, text: "약", date: ymd(at), startTime: `${pad(at.getHours())}:${pad(at.getMinutes())}`, alarmBefore: 0 })] });
    await t.go("calendar.html");
    await t.ev(`window.__clip = []; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (s) => { window.__clip.push(s); return Promise.resolve(); } } });
      window.__shared = 0; navigator.share = () => { window.__shared++; return Promise.resolve(); }; 1`);
    await t.ev(`document.getElementById("sendAlarms").click(); 1`);
    const st = await t.ev(`(() => { const $ = (i) => document.getElementById(i);
      const btns = [...document.querySelectorAll("#alarmSend .dialog-buttons button")].filter(b => !b.hidden).map(b => b.textContent.trim());
      return { open: $("alarmSend").open, note: $("alarmBackupNote").hidden ? null : $("alarmBackupNote").textContent, btns }; })()`);
    eq(st.open, true, "창이 열림");
    eq(st.btns, ["취소", "알람만 보내기", "백업하고 알람 보내기"], "백업이 오래됐을 때 버튼 구성");
    assert(st.note && st.note.includes("8일"), `백업 안내에 지난 날수가 보여야 함: ${st.note}`);
    eq(await t.ev(`document.querySelectorAll("dialog[open]").length`), 1, "확인 창은 하나만");
    await t.ev(`document.getElementById("alarmOnly").click(); 1`);
    await sleep(400);
    eq((await t.ev(`window.__clip`)).length, 1, "알람만 보내기는 알람을 보냄");
    eq(await t.ev(`window.__shared`), 0, "알람만 보내기는 백업 파일을 만들지 않음");
    eq(String(await t.getData("lastBackupAt")), old, "마지막 백업 시각은 그대로");
  }],

  ["메인: 도움말 항목 네 개와 앱으로 설치하기 안내", async (t) => {
    await t.reset();
    await t.go("index.html");
    eq(await t.ev(`[...document.querySelectorAll("details > summary")].map(s => s.textContent.trim())`),
      ["⏰ 알람 연결 — 아이폰", "⏰ 알람 연결 — 갤럭시", "💾 백업하기", "📱 앱으로 설치하기"], "도움말 항목");
    const body = await t.ev(`(() => { const d = [...document.querySelectorAll("details")].find(x => x.querySelector("summary").textContent.includes("앱으로 설치")); d.open = true; d.scrollIntoView(); return d.textContent; })()`);
    for (const word of ["앱 설치", "홈 화면에 추가", "갤럭시", "아이폰", "PC", "백업"]) {
      assert(body.includes(word), `앱 설치 도움말에 "${word}"가 없습니다`);
    }
    const over = await t.ev("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    assert(over <= 1, `도움말을 펼치면 가로로 ${over}px 넘칩니다`);
    await t.shot("help-install");
  }],

  ["앱 설치: 아이콘 PNG 형식·크기가 연결된 곳과 맞고, 서비스 워커가 모두 저장한다", async (t) => {
    // 파일 자체를 읽어 PNG 머리글(IHDR)의 가로·세로를 본다
    const pngSize = (rel) => {
      const b = fs.readFileSync(path.join(ROOT, rel));
      assert(b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${rel}는 PNG 파일이 아닙니다`);
      return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
    };
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.webmanifest"), "utf8"));
    const all = [...m.icons, ...m.shortcuts.flatMap((s) => s.icons || [])];
    for (const i of all) eq(pngSize(i.src), i.sizes, `${i.src} (manifest ${i.sizes})`);
    eq(pngSize("icons/apple-touch-icon.png"), "180x180", "아이폰 홈 화면 아이콘");
    for (const page of PAGES) {
      const html = fs.readFileSync(path.join(ROOT, page), "utf8");
      const fav = html.match(/<link rel="icon"[^>]*sizes="(\d+x\d+)"[^>]*href="([^"]+)"/);
      assert(fav, `${page}: 파비콘 연결이 없습니다`);
      eq(pngSize(fav[2]), fav[1], `${page} 파비콘 크기`);
    }
    for (const svg of ["icons/icon.svg", "icons/icon-maskable.svg"]) {
      assert(/<svg[\s>]/.test(fs.readFileSync(path.join(ROOT, svg), "utf8")), `${svg} 원본이 SVG가 아닙니다`);
    }
    // maskable 아이콘은 가장자리가 잘려도 되도록 네 귀퉁이까지 배경이 칠해져 있어야 한다
    await t.reset();
    const corners = await t.ev(`new Promise((ok) => { const img = new Image(); img.onload = () => {
      const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d"); g.drawImage(img, 0, 0); const w = c.width - 1;
      ok([[0,0],[w,0],[0,w],[w,w]].map(([x,y]) => g.getImageData(x, y, 1, 1).data[3])); };
      img.onerror = () => ok("열리지 않음"); img.src = "icons/icon-maskable-512.png"; })`);
    eq(corners, [255, 255, 255, 255], "maskable 아이콘 귀퉁이 불투명");
    // 서비스 워커 저장 목록에 아이콘·manifest가 모두 들어 있어야 오프라인에서도 아이콘이 보인다
    const sw = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
    const files = new Set([...all.map((i) => i.src), "icons/apple-touch-icon.png", "icons/favicon-32.png", "manifest.webmanifest", ...PAGES]);
    for (const f of files) assert(sw.includes(`"./${f}"`), `sw.js APP_FILES에 ${f}가 없습니다`);
  }],

  ["하루 마무리·일기: 자동 저장", async (t) => {
    await t.reset();
    const today = ymd(new Date());
    await t.go("review.html");
    await t.ev(`const h = document.getElementById("highlight"); h.value = "발표 끝냄"; h.dispatchEvent(new Event("input")); 1`);
    await sleep(1200);
    eq((await t.getData("dailyReviews"))?.[today]?.highlight, "발표 끝냄", "마무리 자동 저장");
    await t.go("diary.html");
    await t.ev(`const b = document.getElementById("body"); b.value = "오늘 일기"; b.dispatchEvent(new Event("input")); 1`);
    await sleep(1200);
    eq((await t.getData("diaryEntries"))?.[today]?.body, "오늘 일기", "일기 자동 저장");
    await t.go("index.html");
    eq(await t.ev(`document.getElementById("diaryStatus").textContent`), "오늘 작성함", "메인에 일기 작성 표시");
    eq(t.errors, [], "자바스크립트 오류");
  }],

  ["앱 설치: manifest와 아이콘이 설치 조건에 맞다", async (t) => {
    await t.reset();
    const m = await t.ev(`fetch("manifest.webmanifest").then(r => r.json())`);
    eq([m.name, m.short_name, m.start_url, m.scope, m.display], ["C.T — 나의 하루", "C.T", "./index.html", "./", "standalone"], "manifest 기본값");
    for (const size of ["192x192", "512x512"]) {
      assert(m.icons.some((i) => i.sizes === size && (i.purpose || "any").includes("any")), `${size} 일반 아이콘이 없습니다`);
    }
    assert(m.icons.some((i) => (i.purpose || "").includes("maskable")), "maskable 아이콘이 없습니다");
    const files = m.icons.map((i) => i.src).concat(["icons/apple-touch-icon.png", "icons/favicon-32.png"]);
    for (const src of files) {
      const size = await t.ev(`new Promise((ok) => { const img = new Image(); img.onload = () => ok(img.naturalWidth + "x" + img.naturalHeight); img.onerror = () => ok("열리지 않음"); img.src = ${JSON.stringify(src)}; })`);
      const want = (m.icons.find((i) => i.src === src) || {}).sizes;
      if (want) eq(size, want, `${src} 크기`);
      else assert(size !== "열리지 않음", `${src}가 열리지 않습니다`);
    }
    for (const page of PAGES) {
      await t.go(page);
      eq(await t.ev(`[document.querySelector('link[rel="manifest"]')?.getAttribute("href"), document.querySelector('meta[name="theme-color"]')?.content]`),
        ["manifest.webmanifest", "#2563eb"], `${page}의 앱 설치 연결`);
    }
  }],

  ["앱 설치: 서비스 워커가 등록되고 인터넷이 끊겨도 네 페이지가 열린다", async (t) => {
    await t.reset();
    await t.setData({ calendarTodos: [todo({ id: 1, text: "오프라인 할일", date: ymd(new Date()) })] });
    await t.go("index.html");
    const ready = await t.ev(`navigator.serviceWorker.ready.then(r => !!r.active)`);
    eq(ready, true, "서비스 워커 활성화");
    await t.go("index.html"); // 서비스 워커가 페이지를 맡게 한 번 더 연다
    eq(await t.ev(`!!navigator.serviceWorker.controller`), true, "서비스 워커가 페이지를 맡음");
    // 브라우저의 오프라인 흉내는 서비스 워커의 네트워크까지 끊지 못해서, 테스트 서버를 실제로 잠시 끈다
    await t.serverOff();
    try {
      // 정말 끊겼는지 확인: 저장해 두지 않은 파일은 받을 수 없어야 한다
      const readme = await t.ev(`fetch("README.md?x=" + Date.now()).then(r => "받음 " + r.status, () => "실패")`);
      eq(readme, "실패", "서버를 끄면 저장하지 않은 파일은 받을 수 없어야 함");
      for (const page of PAGES.concat(["review.html?date=2026-11-30"])) {
        await t.go(page);
        const nav = await t.ev(`document.querySelectorAll("nav.topnav a").length`);
        eq(nav, 4, `오프라인에서 ${page}`);
      }
      await t.go("index.html");
      eq(await t.ev(`document.getElementById("calPreview").textContent`), "다음: 오프라인 할일", "오프라인에서도 기록이 보임");
    } finally {
      await t.serverOn();
    }
    eq(t.errors, [], "자바스크립트 오류");
  }],
];

// ---------- 실행 ----------
const filter = process.argv[2] || "";
const chrome = findChrome();
if (!chrome) {
  console.error("Chromium을 찾지 못했습니다. CHROME_PATH 환경변수로 실행 파일 위치를 알려 주세요.");
  process.exit(2);
}
const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await startBrowser(chrome);
await browser.send("Page.enable");
await browser.send("Runtime.enable");
const tools = makeTools(browser, base, server);
await tools.resize(PHONE.width, PHONE.height);

let passed = 0, failed = 0;
for (const [name, fn] of tests) {
  if (filter && !name.includes(filter)) continue;
  try {
    await fn(tools);
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.log(`  ✗ ${name}\n      ${e.message}`);
    failed++;
  }
}
console.log(`\n통과 ${passed}개, 실패 ${failed}개` + (fs.existsSync(OUT) ? ` · 화면 사진: ${path.relative(ROOT, OUT)}/` : ""));
browser.close();
server.close();
process.exit(failed ? 1 : 0);
