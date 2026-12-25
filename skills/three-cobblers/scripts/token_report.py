#!/usr/bin/env python3
"""统计一个项目两边各用了多少 Token。只读日志,不联网。
用法: python3 -I token_report.py --start 2026-12-23T14:22 [--end 2026-12-25T03:00] --claude 会话ID前缀[,前缀...] [--mark 时间=阶段名 ...]
时间一律 UTC(日志里就是 UTC,北京时间减 8 小时)。Gemini 侧按时间段统计,期间 agy 若还干了别的项目会混进来,先看"对话"明细。
"""
import argparse, collections, glob, json, os
H = os.path.expanduser('~'); K = ('fresh', 'write', 'cache', 'out')
def load(p):
    with open(p, errors='replace') as f:
        for l in f:
            try: yield json.loads(l)
            except ValueError: pass
def wan(n): return f'{n/1e8:.2f}亿' if n >= 1e8 else f'{n/1e4:.1f}万'
def show(name, c):
    t = sum(c[k] for k in K)
    print(f"{name:<26} 请求{c['calls']:>5} | 新输入 {wan(c['fresh']):>8} | 写缓存 {wan(c['write']):>8} | 读缓存 {wan(c['cache']):>8} | 输出 {wan(c['out']):>8} | 合计 {wan(t)}")
def main():
    a = argparse.ArgumentParser(); a.add_argument('--start', required=True); a.add_argument('--end', default='9999'); a.add_argument('--claude', default=''); a.add_argument('--mark', action='append', default=[])
    a = a.parse_args(); marks = sorted((m.split('=', 1) for m in a.mark), key=lambda m: m[0])
    phase = lambda ts: next((n for t, n in reversed(marks) if ts >= t), '(开头)') if marks else '全部'
    for side in ('Claude', 'Gemini'):
        calls = {}  # 唯一请求 -> (时间, 模型, 对话, 用量);同一条回复在 Claude 日志里会写多行,取最大值
        if side == 'Claude':
            for pre in filter(None, a.claude.split(',')):
                for p in glob.glob(f'{H}/.claude/projects/*/{pre}*.jsonl') + glob.glob(f'{H}/.claude/projects/*/{pre}*/**/*.jsonl', recursive=True):
                    for r in load(p):
                        m = r.get('message') or {}; u = m.get('usage'); ts = r.get('timestamp', '')
                        if r.get('type') != 'assistant' or not u or not a.start <= ts <= a.end or m.get('model') == '<synthetic>': continue
                        v = [u.get(k) or 0 for k in ('input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens')]
                        old = calls.get(m['id']); calls[m['id']] = (old[0] if old else ts, m.get('model'), pre[:8], [max(x) for x in zip(v, old[3])] if old else v)
        else:
            for p in glob.glob(f'{H}/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl'):
                sid = p.split('/brain/')[1].split('/')[0]
                for r in load(p):
                    ts = r.get('created_at', '')
                    if 'input_tokens' in r and a.start <= ts <= a.end:
                        calls[(sid, r.get('step_index'))] = (ts, r.get('model'), sid[:8], [r.get('input_tokens') or 0, 0, r.get('cache_read_tokens') or 0, r.get('output_tokens') or 0])
        G = {k: collections.defaultdict(collections.Counter) for k in ('阶段', '模型', '对话')}; T = collections.Counter()
        for ts, model, sid, v in sorted(calls.values(), key=lambda x: x[0]):
            for c in (T, G['阶段'][phase(ts)], G['模型'][model], G['对话'][sid]):
                c['calls'] += 1
                for k, n in zip(K, v): c[k] += n
        print(f'\n===== {side} ====='); show('总计', T)
        for g, d in G.items():
            print(f'-- 按{g}')
            for n, c in list(d.items())[:12]: show('  ' + str(n), c)
            if len(d) > 12:
                r = collections.Counter()
                for c in list(d.values())[12:]: r.update(c)
                show(f'  其余{len(d)-12}个', r)
main()
