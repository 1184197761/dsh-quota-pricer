/**
 * @local/dsh-quota-pricer
 *
 * 让 DSH 自动选模型能感知"当前生效单价"。
 *
 * 背景：dsh-smart-provider 的成本估算全靠 lib/pricing.js 的价格表，但那张表
 * 只认 registry/pricing.user.json 的静态内容。促销折扣（DeepSeek 日间 5 折、
 * Trae 错峰 5 折）是时间函数，静态表表达不了。
 *
 * 本插件做的事：
 *   1. 读 base-prices.json（原价/高峰时的 creditMultiplier 倍率）
 *   2. 每个入口按 rule 判断"此刻是否在折扣窗口"，算出 effective 倍率
 *   3. 乘 PRICE_SCALE 转成 per-token 美元量级，原子重写
 *      dsh-smart-provider/registry/pricing.user.json
 *   4. smart-provider 的 loadIndex() 已带 mtime 重载（SMART_PRICING_MTIME_RELOAD），
 *      文件一变，下一次定价查询就取到新表 —— 无需重启、无需重载插件。
 *
 * 纯离线时间函数：不联网、不建计划任务、不建 vbs、不建启动项。
 */

import { readFileSync, writeFileSync, renameSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const name = 'dsh-quota-pricer';
export const inject = ['tools', 'llm'];

const HERE = dirname(fileURLToPath(import.meta.url));

/** DSH 家目录：环境变量优先，其次 ~/.dsh。所有路径都从这里推导，不写死本机路径。 */
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');

/** 运行中的 profile 名（决定 node_modules 探测路径）。 */
const PROFILE = process.env.DSH_PROFILE || 'desktop';

/** 倍率 -> 每 token 美元。倍率 1.0 视作 $1/M，即量级 1e-6。只用于相对比较与成本台账，绝对精度不重要。 */
const PRICE_SCALE = 1e-6;

const BASE_FILE = join(HERE, 'base-prices.json');

/** smart-provider 插件真实目录（验收时在这里 import 它的 pricing.js 做同进程实查）。 */
const SMART_DIR =
  process.env.DSH_SMART_PROVIDER_DIR || join(DSH_HOME, 'dsh-plugins', 'dsh-smart-provider');

const OUT_FILE = join(
  process.env.DSH_QUOTA_PRICER_OUT || join(SMART_DIR, 'registry', 'pricing.user.json'),
);

/**
 * 第二份产物：smart-provider 的 lib/live-order.js 读这张表，把「同一个受控模型
 * 集合」里的 hop 按当前生效单价重排（只重排、不增删）。价格表本身只影响
 * 同一 hop 内的账号排序，改不了「先试哪个模型」——那需要这份顺序。
 *
 * 写法：把 base-prices.json 的全部条目按 effective 升序排开。live-order.js
 * 只认 chain 里真实出现的 hop，未出现的键被忽略，所以全局排序等价于
 * 「在受控集合内按当前价格升序」。
 */
const ORDER_FILE = join(
  process.env.DSH_QUOTA_PRICER_ORDER_OUT || join(SMART_DIR, 'registry', 'order.user.json'),
);

const TZ = 'Asia/Shanghai';
const REFRESH_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------- 时间工具

const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hour12: false,
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

/** @returns {{weekday:number, minutes:number, hhmm:string}} 周日=0 … 周六=6 */
function zonedNow(nowMs = Date.now()) {
  const parts = fmt.formatToParts(new Date(nowMs));
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[get('weekday')];
  const h = Number(get('hour')) % 24;
  const m = Number(get('minute'));
  const hh = String(h).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  return { weekday: wd ?? 0, minutes: h * 60 + m, hhmm: `${hh}:${mm}` };
}

const isWeekday = (wd) => wd >= 1 && wd <= 5;

// ---------------------------------------------------------------- 折扣规则

/**
 * 每个 rule 返回 { factor, why }
 * factor: 1 = 原价，0.5 = 5 折
 */
const RULES = {
  /** 无折扣，始终原价 */
  flat: () => ({ factor: 1, why: '无折扣' }),

  /**
   * WorkBuddy DeepSeek 日间促销：
   *   周一至周五 09:00–12:00、14:00–18:00 属高峰原价，其余时段积分 5 折。
   * 来源：/plugins/dsh-connect-workbuddy/usage?region=cn 的
   *   models[].promos[id=ds-discount-daytime-badge-202608].hover.textZh
   *   schedule.timezone = Asia/Shanghai
   */
  'workbuddy-ds-peak': ({ weekday, minutes }) => {
    if (!isWeekday(weekday)) return { factor: 0.5, why: '周末 5 折' };
    const peak = (minutes >= 540 && minutes < 720) || (minutes >= 840 && minutes < 1080);
    return peak ? { factor: 1, why: '工作日高峰原价' } : { factor: 0.5, why: '工作日非高峰 5 折' };
  },

  /**
   * Trae 错峰折扣：activityDiscount.offPeak
   *   discountPercent 50，timeZone Asia/Shanghai
   *   windows（分钟窗口）= 工作日 [0,540] [720,840] [1080,1440]，周末 [0,1440]
   * 窗口内 = 错峰 = 5 折。
   */
  'trae-offpeak': ({ weekday, minutes }) => {
    const windows =
      weekday === 0 || weekday === 6
        ? [[0, 1440]]
        : [
            [0, 540],
            [720, 840],
            [1080, 1440],
          ];
    const inWindow = windows.some(([a, b]) => minutes >= a && minutes < b);
    return inWindow ? { factor: 0.5, why: '错峰 5 折' } : { factor: 1, why: '非错峰原价' };
  },
};

// ---------------------------------------------------------------- 计算与落盘

function readBase() {
  const doc = JSON.parse(readFileSync(BASE_FILE, 'utf8'));
  const entries = Array.isArray(doc?.entries) ? doc.entries : [];
  return entries.filter(
    (e) => e && typeof e.provider === 'string' && typeof e.model === 'string' && Number.isFinite(Number(e.base)),
  );
}

/**
 * @returns {{doc:object, rows:Array, now:object}}
 *   doc  = 可直接写进 pricing.user.json 的结构
 *   rows = 人类可读的行（工具输出用）
 */
export function computeTable(nowMs = Date.now()) {
  const now = zonedNow(nowMs);
  const base = readBase();
  const rows = [];
  const entries = [];

  for (const e of base) {
    const rule = RULES[e.rule] ?? RULES.flat;
    const { factor, why } = rule(now);
    const effective = Number(e.base) * factor;
    const perToken = effective * PRICE_SCALE;
    entries.push({
      provider: e.provider,
      model: e.model,
      input: perToken,
      output: perToken,
      note: `${e.label ?? ''} base=${e.base} ×${factor} (${why}) @${now.hhmm} ${TZ}`.trim(),
    });
    rows.push({
      provider: e.provider,
      model: e.model,
      base: Number(e.base),
      factor,
      effective,
      why,
    });
  }

  const doc = {
    _generatedBy: '@local/dsh-quota-pricer',
    _generatedAt: new Date(nowMs).toISOString(),
    _localTime: `${now.hhmm} ${TZ}`,
    _scale: `creditMultiplier × ${PRICE_SCALE} = USD/token`,
    entries,
  };

  return { doc, rows, now };
}

function atomicWrite(path, body) {
  const tmp = path + '.tmp';
  writeFileSync(tmp, body, 'utf8');
  renameSync(tmp, path);
}

function writeTable(reason) {
  const { doc, rows, now } = computeTable();
  atomicWrite(OUT_FILE, JSON.stringify(doc, null, 2) + '\n');

  // 顺序表：只排序不筛选，未知 hop 由 live-order.js 忽略。
  const order = [...rows]
    .sort((a, b) => (a.effective - b.effective) || a.model.localeCompare(b.model))
    .map((r) => `${r.provider}/${r.model}`);
  atomicWrite(
    ORDER_FILE,
    JSON.stringify(
      {
        _generatedBy: '@local/dsh-quota-pricer',
        _generatedAt: new Date().toISOString(),
        _localTime: `${now.hhmm} ${TZ}`,
        _note: '按当前生效单价升序；smart-provider/lib/live-order.js 只重排受控集合内的 hop',
        order,
      },
      null,
      2,
    ) + '\n',
  );

  state.lastWriteMs = Date.now();
  state.lastReason = reason;
  state.lastRows = rows;
  state.lastOrder = order;
  state.lastLocal = `${now.hhmm} ${TZ}`;
  return { doc, rows, now };
}

const state = {
  lastWriteMs: 0,
  lastReason: '-',
  lastRows: [],
  lastOrder: [],
  lastLocal: '-',
  writes: 0,
  errors: [],
  timer: null,
};

function tick(reason) {
  try {
    writeTable(reason);
    state.writes += 1;
  } catch (err) {
    state.errors.push(`${new Date().toISOString()} ${reason}: ${err?.message ?? err}`);
    if (state.errors.length > 10) state.errors.shift();
  }
}

// ---------------------------------------------------------------- 同进程实查

/**
 * 验收要机器判据：「smart-provider 真的读到这张表了吗」不能靠文件字节数猜。
 * 本函数在 DSH 进程内直接 import smart-provider 的 pricing.js / live-order.js，
 * 读它们的真实状态；并比对「经 profile junction 的路径」与「插件真实路径」
 * 是否解析到同一个模块实例（Node 默认 realpath 解析软链，是则为同一份缓存）。
 */
async function liveProbe() {
  const real = join(SMART_DIR, 'lib', 'pricing.js')
  const viaProfile = join(
    DSH_HOME, 'profiles', PROFILE, 'node_modules',
    'dsh-smart-provider', 'lib', 'pricing.js',
  )
  const toUrl = (p) => 'file:///' + p.replace(/\\/g, '/')
  const out = []
  try {
    const a = await import(toUrl(real))
    let same = null
    try {
      const b = await import(toUrl(viaProfile))
      same = a === b
    } catch { same = null }
    out.push(`pricing.js      source=${a.pricingSource()}  hasRealPrices=${a.pricingHasRealPrices()}  entries=${a.priceCount()}  ${same === null ? '(junction 路径不可达)' : same ? 'junction 与真实路径同一模块实例' : '⚠ 两个实例，探针不代表宿主'}`)
    const q = a.priceForExact('qoder', 'dfmodel')
    const w = a.priceForExact('workbuddy', 'deepseek-v4.1-flash')
    out.push(`  qoder/dfmodel               input=${q.input}  known=${q.known}  est=${q.estimated ?? false}`)
    out.push(`  workbuddy/deepseek-v4.1-flash input=${w.input}  known=${w.known}  est=${w.estimated ?? false}`)
  } catch (err) {
    out.push(`pricing.js      探测失败：${err?.message ?? err}`)
  }
  try {
    const o = await import(toUrl(join(SMART_DIR, 'lib', 'live-order.js')))
    const src = o.liveOrderSource()
    const ver = o.LIVE_ORDER_VERSION ?? '(无版本号=旧代码)'
    const hurdle = typeof o.liveOrderHurdle === 'function' ? o.liveOrderHurdle() : null
    out.push(`live-order.js   ${src.count} 条  ${src.path}`)
    out.push(`  策略 ${ver}${hurdle === null ? '' : `  换链首门槛 ${(hurdle * 100).toFixed(0)}%`}`)
    if (src.count) out.push(`  前 4 项 ${src.order.slice(0, 4).join(' → ')}`)
  } catch (err) {
    out.push(`live-order.js   探测失败：${err?.message ?? err}`)
  }
  try {
    const llm = hostCtx?.get?.('llm') ?? hostCtx?.llm
    if (llm?.listModels) {
      const models = await llm.listModels('smart')
      const one = models.find((m) => m.id === 'smart')
      out.push(`模型名(界面)  ${one ? one.name : '(取不到 smart)'}`)
    } else {
      out.push('模型名(界面)  (宿主 llm 不可用)')
    }
  } catch (err) {
    out.push(`模型名(界面)  探测失败：${err?.message ?? err}`)
  }
  return out
}

/** 同步版：给 execute() 用；首次调用时预取，之后复用（最长 3 秒）。 */
let probeCache = { at: 0, lines: ['(尚未探测)'] }
/** 宿主 ctx（apply 时捕获），用于在真实进程里查 smart 的 catalog 名字。 */
let hostCtx = null;
async function liveProbeLinesCached() {
  if (Date.now() - probeCache.at < 3000) return probeCache.lines
  const lines = await liveProbe()
  probeCache = { at: Date.now(), lines }
  return lines
}

// ---------------------------------------------------------------- 状态文案

function iso(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

/** smart-provider 的成本台账；每行是一条真实请求，price_known=true 才说明它读到了价格表。 */
function costLedgerLines() {
  const out = [];
  const file =
    process.env.DSH_SMART_COST_FILE || join(DSH_HOME, 'smart-provider', 'cost.jsonl');
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [`smart 用量台账  ${file}\n  (文件不存在，说明还没走过 smart 路由)`];
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      /* 坏行跳过 */
    }
  }
  if (!rows.length) return [`smart 用量台账  ${file}\n  (空)`];

  const known = rows.filter((r) => r.price_known === true);
  const priced = rows.filter((r) => Number(r.estimated_cost_usd) > 0);
  const last = rows[rows.length - 1];
  const stamp = (r) => String(r.finished_at ?? r.started_at ?? r.timestamp ?? '').replace('T', ' ').slice(0, 19);

  out.push(`smart 用量台账  ${file}`);
  out.push(
    `  共 ${rows.length} 条请求；price_known=true ${known.length} 条；estimated_cost_usd>0 ${priced.length} 条`,
  );
  out.push(
    `  最后一条  ${stamp(last)}  ${last.outer_model} → ${last.actual_provider}/${last.actual_model}` +
      `  ${last.input_tokens}in/${last.output_tokens}out  $${last.estimated_cost_usd}  price_known=${last.price_known}`,
  );
  if (!known.length) {
    out.push('  ⚠ 还没有一条请求吃到价格表：说明当前会话没走 smart 路由（会话沿用启动时的 provider），');
    out.push('    或 smart-provider 尚未重载。新开一个会话即可产生第一条 price_known=true 的记录。');
  } else {
    const tail = known.slice(-3);
    for (const r of tail) {
      out.push(
        `  ✓ ${stamp(r)}  ${r.actual_provider}/${r.actual_model}  $${r.estimated_cost_usd}  price_known=true`,
      );
    }
  }
  return out;
}

const LEDGER_FILE =
  process.env.DSH_SMART_COST_FILE || join(DSH_HOME, 'smart-provider', 'cost.jsonl');

function ledgerRows() {
  let raw = '';
  try {
    raw = readFileSync(LEDGER_FILE, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      /* 坏行跳过 */
    }
  }
  return rows;
}

/**
 * 真发一条 1-token 请求走 smart 路由，看它落到哪个模型、成本是否非零。
 * 这是「折扣 → 成本 → 选择」整条链路的真实证据；不发请求就只能靠推断。
 */
async function probeRequest(ctx) {
  const llm = ctx.get?.('llm') ?? ctx.llm;
  if (!llm || typeof llm.stream !== 'function') {
    return 'ctx.get("llm") 拿不到 stream()，无法真发请求（插件仍可正常出表）。';
  }

  const before = ledgerRows().length;
  const lines = ['真实请求自检（1 token，走 provider=smart / model=smart）'];
  let usage = null;
  let failure = null;
  let outText = '';
  try {    const stream = llm.stream({
      provider: 'smart',
      model: 'smart',
      messages: [{ role: 'user', content: [{ type: 'text', text: '1' }] }],
      maxTokens: 1,
      purpose: 'quota-price-probe',
    });
    for await (const chunk of stream) {
      if (chunk?.type === 'usage') usage = chunk.usage;
      if (chunk?.type === 'text' && typeof chunk.text === 'string') outText += chunk.text;
      const kind = chunk?.type === 'finish' ? chunk.reason?.kind : undefined;
      if (kind && kind !== 'stop' && kind !== 'max-tokens' && kind !== 'tool-calls') {
        failure = chunk.reason?.failure ?? { code: kind };
      }
    }
  } catch (err) {
    failure = { code: 'TRANSPORT', message: String(err?.message ?? err) };
  }

  // 成本台账是批量落盘的（costFlushIntervalMs / costBatchSize），轮询等它写出来
  let fresh = [];
  for (let i = 0; i < 12; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    fresh = ledgerRows().slice(before);
    if (fresh.length) break;
  }

  if (failure) {
    lines.push(`  ✗ 失败  ${failure.code}  ${failure.message ?? ''}`.trimEnd());
  } else {
    lines.push(`  ✓ 返回文本 ${JSON.stringify(outText)}`);
  }
  if (usage) {
    lines.push(
      `  usage  ${usage.inputTokens ?? usage.input ?? '?'}in / ${usage.outputTokens ?? usage.output ?? '?'}out` +
        `  cost=${usage.cost ?? usage.estimatedCostUsd ?? '?'}`,
    );
  }

  if (!fresh.length) {
    lines.push('  ⚠ 成本台账 6 秒内没有新增记录（或本次请求没进 smart 适配器）');
    lines.push('    重跑一次本工具即可；仍为空说明当前进程没用 smart 路由。');
    return lines.join('\n');
  }

  for (const r of fresh.slice(-3)) {
    const priceNote = r.price_known === true ? 'price_known=true（吃到价格表）' : 'price_known=false（仍在粗估）';
    lines.push(
      `  ${r.outer_model} → ${r.actual_provider}/${r.actual_model}` +
        `  hop=${r.hop_index}  $${r.estimated_cost_usd}  ${priceNote}`,
    );
  }
  const anyKnown = fresh.some((r) => r.price_known === true);
  const anyCost = fresh.some((r) => Number(r.estimated_cost_usd) > 0);
  if (anyKnown && anyCost) {
    lines.push('  ✓ 闭环成立：本次请求的模型选择与成本都由价格表决定');
  } else if (!anyKnown) {
    lines.push('  ✗ 闭环未成立：请求走了 smart，但没吃到价格表（检查 registry/pricing.user.json）');
  } else {
    lines.push('  ⚠ 读到了价格表但成本为 0：命中的是零价模型（free 档）');
  }
  return lines.join('\n');
}

function statusText() {
  const lines = [];
  const nowMs = Date.now();  const { rows, now } = computeTable(nowMs);

  let outMtime = '-';
  let outBytes = '-';
  try {
    const s = statSync(OUT_FILE);
    outMtime = iso(s.mtimeMs);
    outBytes = String(s.size);
  } catch {
    outMtime = '(文件不存在)';
  }

  let orderMtime = '-';
  let orderBytes = '-';
  try {
    const s = statSync(ORDER_FILE);
    orderMtime = iso(s.mtimeMs);
    orderBytes = String(s.size);
  } catch {
    orderMtime = '(文件不存在)';
  }

  const next = state.lastWriteMs ? state.lastWriteMs + REFRESH_MS : nowMs;
  const sleepMin = Math.max(0, Math.round((next - nowMs) / 60000 * 10) / 10);

  lines.push('@local/dsh-quota-pricer');
  lines.push(`本机时间      ${now.hhmm} ${TZ}（周${'日一二三四五六'[now.weekday]}）`);
  lines.push(`价格表        ${OUT_FILE}`);
  lines.push(`  mtime ${outMtime}  ${outBytes} B`);
  lines.push(`顺序表        ${ORDER_FILE}`);
  lines.push(`  mtime ${orderMtime}  ${orderBytes} B`);
  lines.push(`上次重写      ${iso(state.lastWriteMs)}  reason=${state.lastReason}  累计 ${state.writes} 次`);
  lines.push(`下次刷新      约 ${sleepMin} 分钟后（每 5 分钟）`);
  lines.push(`换算口径      creditMultiplier × ${PRICE_SCALE} = USD/token`);
  lines.push('');
  lines.push('smart-provider 是否真读到了这张表（同一进程内实查，不是猜）：');
  for (const line of probeCache.lines) lines.push('  ' + line);
  lines.push('');
  lines.push(`smart 优先顺序（按当前生效单价升序，live-order.js 只取 chain 里有的）：`);
  lines.push('  ' + (state.lastOrder.length ? state.lastOrder.slice(0, 8).join(' → ') : '(未生成)'));
  lines.push('');
  for (const line of costLedgerLines()) lines.push(line);
  if (state.errors.length) {
    lines.push('');
    lines.push('最近错误：');
    for (const e of state.errors.slice(-3)) lines.push('  ' + e);
  }

  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.provider)) groups.set(r.provider, []);
    groups.get(r.provider).push(r);
  }

  for (const [provider, list] of groups) {
    const discounted = list.filter((r) => r.factor < 1);
    lines.push('');
    lines.push(
      `[${provider}] ${list.length} 个模型，${discounted.length} 个当前在折扣` +
        (discounted.length ? `（${[...new Set(discounted.map((r) => r.why))].join(' / ')}）` : ''),
    );
    for (const r of list.sort((a, b) => a.effective - b.effective)) {
      const mark = r.factor < 1 ? '↓' : ' ';
      const pct = r.factor < 1 ? `5折` : '原价';
      lines.push(
        `  ${mark} ${r.model.padEnd(24)} 倍率 ${String(r.base).padStart(5)} → ${String(r.effective).padStart(6)}  ${pct}  ${r.why}`,
      );
    }
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------- 插件入口

export function apply(ctx) {
  hostCtx = ctx;
  // 启动即算一次，确保表存在且是最新的
  tick('startup');

  // 预热同进程实查（execute 是同步返回字符串，探测要先做）
  probeCache.lines = ['(正在探测…)'];
  void liveProbeLinesCached().catch(() => {});

  state.timer = setInterval(() => tick('interval'), REFRESH_MS);
  state.timer.unref?.();

  ctx.tools.register({
    name: 'quota_price_status',
    description:
      '查看 @local/dsh-quota-pricer 当前生效的价格表：每个 provider/model 的原价倍率、此刻是否在折扣窗口、换算后的 USD/token、输出文件 mtime 与下次刷新时间；并在同一进程内实查 smart-provider 是否真的读到了这张表。只读。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      await liveProbeLinesCached().catch(() => {});
      return statusText();
    },
  });

  ctx.tools.register({
    name: 'quota_price_probe',
    description:
      '真发一条 1-token 请求走 provider=smart / model=smart，再从成本台账读回它落到哪个 provider/model、estimated_cost_usd 与 price_known，用来证明「折扣 → 成本 → 模型选择」整条链路真的通了。会消耗极少额度。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      try {
        return await probeRequest(ctx);
      } catch (err) {
        return `探测抛错：${String(err?.stack ?? err)}`;
      }
    },
  });

  ctx.on?.('dispose', () => {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  });
}
