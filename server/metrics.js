'use strict';
/* 极简 Prometheus 指标：计数器 / 仪表 / 直方图，不引依赖，直接输出文本格式 */

const counters = new Map(); // name -> { help, type, values: Map(labelsKey -> {labels, value}) }
const gauges = new Map();
const histograms = new Map(); // name -> { help, buckets: number[], values: Map(labelsKey -> {labels, counts: [], sum, count}) }

function labelKey(labels) {
  const keys = Object.keys(labels || {}).sort();
  return keys.map((k) => `${k}="${String(labels[k]).replace(/"/g, '\\"')}"`).join(',');
}

function register(map, name, help, type) {
  if (!map.has(name)) map.set(name, { help, type, values: new Map() });
  return map.get(name);
}

function inc(name, help, labels = {}, delta = 1) {
  const m = register(counters, name, help, 'counter');
  const key = labelKey(labels);
  const cur = m.values.get(key) || { labels, value: 0 };
  cur.value += delta;
  m.values.set(key, cur);
}

function gauge(name, help, value, labels = {}) {
  const m = register(gauges, name, help, 'gauge');
  m.values.set(labelKey(labels), { labels, value });
}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function observe(name, help, value, labels = {}) {
  let m = histograms.get(name);
  if (!m) {
    m = { help, buckets: DEFAULT_BUCKETS, values: new Map() };
    histograms.set(name, m);
  }
  const key = labelKey(labels);
  const cur = m.values.get(key) || { labels, counts: new Array(m.buckets.length).fill(0), sum: 0, count: 0 };
  for (let i = 0; i < m.buckets.length; i++) if (value <= m.buckets[i]) cur.counts[i]++;
  cur.sum += value;
  cur.count++;
  m.values.set(key, cur);
}

function renderText() {
  const out = [];
  for (const [name, m] of counters) {
    out.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} counter`);
    for (const { labels, value } of m.values.values()) out.push(`${name}${fmtLabels(labels)} ${value}`);
  }
  for (const [name, m] of gauges) {
    out.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} gauge`);
    for (const { labels, value } of m.values.values()) out.push(`${name}${fmtLabels(labels)} ${value}`);
  }
  for (const [name, m] of histograms) {
    out.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} histogram`);
    for (const { labels, counts, sum, count } of m.values.values()) {
      let cum = 0;
      for (let i = 0; i < m.buckets.length; i++) {
        cum = counts[i];
        out.push(`${name}_bucket${fmtLabels({ ...labels, le: m.buckets[i] })} ${cum}`);
      }
      out.push(`${name}_bucket${fmtLabels({ ...labels, le: '+Inf' })} ${count}`);
      out.push(`${name}_sum${fmtLabels(labels)} ${sum}`);
      out.push(`${name}_count${fmtLabels(labels)} ${count}`);
    }
  }
  // 进程级指标
  const mem = process.memoryUsage();
  out.push('# HELP process_resident_memory_bytes 常驻内存', '# TYPE process_resident_memory_bytes gauge', `process_resident_memory_bytes ${mem.rss}`);
  out.push('# HELP process_heap_used_bytes JS 堆使用量', '# TYPE process_heap_used_bytes gauge', `process_heap_used_bytes ${mem.heapUsed}`);
  out.push('# HELP process_uptime_seconds 运行时长', '# TYPE process_uptime_seconds gauge', `process_uptime_seconds ${process.uptime().toFixed(1)}`);
  return out.join('\n') + '\n';
}

function fmtLabels(labels) {
  const k = labelKey(labels);
  return k ? `{${k}}` : '';
}

function snapshot() {
  const out = {};
  for (const [name, m] of counters) {
    out[name] = {};
    for (const { labels, value } of m.values.values()) out[name][labelKey(labels) || '_'] = value;
  }
  return out;
}

module.exports = { inc, gauge, observe, renderText, snapshot };
