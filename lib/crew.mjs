/**
 * 人选：谁当老板、谁干活、谁做图。每个项目自己定，开工时由用户指定。
 *
 * 干活的人写成一个短编号：
 *   agy               谷歌 AI（反重力命令行）
 *   agy:模型名         谷歌 AI，指定模型
 *   dsh               dsh 里配好的默认模型，一般是 DeepSeek
 *   dsh:来源::模型名    dsh 里的其他模型，例如混元 Hy4
 */
export const BOSSES = Object.freeze({ claude: 'Claude', antigravity: '反重力（谷歌 AI）' });

const GOOGLE = /^(agy|gemini|google|antigravity|谷歌|反重力)/i;
const FAMILY = [
  [/deepseek/i, () => 'DeepSeek'],
  [/(?:hunyuan|\bhy)-?(\d+(?:\.\d+)?)?/i, m => `混元${m[1] ? ` Hy${m[1]}` : ''}`],
  [/glm-?(\d+(?:\.\d+)?)?/i, m => `GLM${m[1] ? ` ${m[1]}` : ''}`],
  [/kimi/i, () => 'Kimi'],
  [/qwen/i, () => '通义千问'],
  [/minimax/i, () => 'MiniMax']
];
const plain = s => String(s || '').toLowerCase().replace(/混元/g, 'hy').replace(/hunyuan-?/g, 'hy').replace(/[\s_\-（）()]/g, '');
const tail = model => String(model || '').split('::').pop().split('/').pop();

/** 给人看的名字 */
export function workerLabel(engine, model = '') {
  if (engine === 'agy') return '谷歌 AI';
  const name = tail(model);
  for (const [re, label] of FAMILY) {
    const m = name.match(re);
    if (m) return label(m);
  }
  return !name || name === 'dsh' ? 'DeepSeek' : name;
}

export const workerId = (engine, model = '') => (model ? `${engine}:${model}` : engine);

export function parseWorkerId(id) {
  const m = String(id || '').trim().match(/^(agy|dsh)(?::(.+))?$/s);
  return m ? { engine: m[1], model: (m[2] || '').trim() } : null;
}

/** 这台电脑上现在能用的人选 */
export function listWorkers(engines) {
  const out = [];
  if (engines.agy?.installed) out.push({ id: 'agy', engine: 'agy', model: '', label: '谷歌 AI', detail: engines.agy.availableModels?.[0]?.value || '', image: true });
  if (engines.dsh?.installed) {
    const active = engines.dsh.dshConfig?.activeModel || '';
    out.push({ id: 'dsh', engine: 'dsh', model: '', label: workerLabel('dsh', active), detail: active || '默认模型', image: false });
    for (const m of engines.dsh.availableModels || []) {
      if (!m?.value || tail(m.value) === tail(active)) continue;
      out.push({ id: `dsh:${m.value}`, engine: 'dsh', model: m.value, label: workerLabel('dsh', m.model || m.value), detail: tail(m.value), image: false });
    }
  }
  return out;
}

/** 把用户说的「谷歌」「hy4」「DeepSeek」对上具体的人；对不上返回 null */
export function findWorker(text, engines) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const list = listWorkers(engines);
  const exact = list.find(w => w.id === raw);
  if (exact) return exact;
  const byId = parseWorkerId(raw);
  if (byId) return engines[byId.engine]?.installed ? { id: raw, ...byId, label: workerLabel(byId.engine, byId.model), detail: byId.model, image: byId.engine === 'agy' } : null;
  if (GOOGLE.test(raw)) return list.find(w => w.engine === 'agy') || null;
  const key = plain(raw);
  if (!key) return null;
  const models = list.filter(w => w.engine === 'dsh');
  return models.find(w => plain(w.detail) === key || plain(w.label) === key)
    || models.filter(w => plain(w.detail).includes(key) || plain(w.label).includes(key)).sort((a, b) => a.detail.length - b.detail.length)[0]
    || null;
}

export function findBoss(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  if (/claude/i.test(raw)) return 'claude';
  return GOOGLE.test(raw) ? 'antigravity' : '';
}

/** 没指定人选时，告诉老板去问用户 */
export function needWorker(engines, asked = '') {
  const list = listWorkers(engines);
  const choices = list.slice(0, 30).map(w => ({ worker: w.id, name: w.label, model: w.detail }));
  if (!list.length) return { ok: false, code: 'no-worker', error: '这台电脑还没装能干活的 AI。至少装一个：谷歌 AI（agy）或 DeepSeek（dsh）。', choices };
  return {
    ok: false, code: 'need-worker', choices,
    error: asked ? `这台电脑上没有「${asked}」。请从 choices 里选，或让用户换一个。`
      : '这个项目还没指定谁来干活。先问用户选谁（choices 里是能用的），再用 cobblers_plan({ cwd, worker }) 记下来，不要替用户决定。'
  };
}
