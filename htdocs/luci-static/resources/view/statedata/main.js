'use strict';
'require view';
'require rpc';
'require uci';

var callStatus = rpc.declare({
	object: 'luci.statedata',
	method: 'status',
	expect: {
		running: false,
		last_sample: null,
		version: '',
		db_path: '',
		db_size: 0,
		counts: {}
	}
});

var callRealtime = rpc.declare({
	object: 'luci.statedata',
	method: 'realtime'
});

var callHistory = rpc.declare({
	object: 'luci.statedata',
	method: 'history',
	params: [ 'from', 'to', 'metrics', 'mounts', 'process', 'resolution', 'limit' ]
});

var callSettingsGet = rpc.declare({
	object: 'luci.statedata',
	method: 'settings_get'
});

var callSettingsSet = rpc.declare({
	object: 'luci.statedata',
	method: 'settings_set',
	params: [ 'config' ]
});

var callClear = rpc.declare({
	object: 'luci.statedata',
	method: 'clear'
});

var state = {
	root: null,
	activeTab: 'realtime',
	refs: {},
	ring: { ts: [], cpu: [], mem: [] },
	charts: {},
	liveProcesses: [],
	lastLive: null,
	realtimeInterval: 2,
	pollTimer: null,
	inflight: false,
	failures: 0,
	settingsLoaded: false,
	settingsLoading: false,
	dataInited: false,
	queryBusy: false
};

var COLORS = [ '#2b7de9', '#e8590c', '#2f9e44', '#9c36b5', '#c92a2a', '#0c8599',
	'#f08c00', '#5f3dc4', '#495057', '#a61e4d' ];

function resource(path) {
	if (typeof L !== 'undefined' && L && typeof L.resource === 'function')
		return L.resource(path);
	return '/luci-static/resources/' + path;
}

function load_uplot() {
	if (typeof uPlot !== 'undefined')
		return Promise.resolve();

	return new Promise(function(resolve) {
		var script = document.createElement('script');
		script.src = resource('statedata/uplot.min.js');
		script.async = true;
		script.onload = function() { resolve(); };
		script.onerror = function() { resolve(); };
		document.head.appendChild(script);
	});
}

function pad2(n) {
	return n < 10 ? '0' + n : '' + n;
}

function fmt_ts(ts) {
	var d;

	if (!ts)
		return _('暂无');

	d = new Date(ts * 1000);
	if (isNaN(d.getTime()))
		return _('暂无');

	return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
		' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function fmt_uptime(seconds) {
	var n = Number(seconds);

	if (!isFinite(n) || n < 0)
		return '—';

	var d = Math.floor(n / 86400);
	var h = Math.floor((n % 86400) / 3600);
	var m = Math.floor((n % 3600) / 60);

	if (d > 0)
		return d + ' ' + _('天') + ' ' + h + ' ' + _('小时');
	if (h > 0)
		return h + ' ' + _('小时') + ' ' + m + ' ' + _('分钟');
	return m + ' ' + _('分钟');
}

function api_error_text(err) {
	var code = err && err.code ? '' + err.code : '';
	var msg = err && err.message ? '' + err.message : '';
	var details = err && err.details;
	var db_errors = {
		'failed to query history': _('查询历史失败'),
		'failed to query CPU history': _('查询 CPU 历史失败'),
		'failed to query memory history': _('查询内存历史失败'),
		'failed to query disk history': _('查询磁盘历史失败'),
		'failed to query process history': _('查询进程历史失败'),
		'failed to save UCI configuration': _('保存配置失败'),
		'failed to read database': _('读取数据库失败'),
		'failed to clear history': _('清空历史失败')
	};

	if (code === 'E_NO_DATA')
		return _('采集器尚未产生样本');

	if (code === 'E_DB')
		return db_errors[msg] || _('数据库操作失败');

	if (code === 'E_PARAM') {
		if (msg === 'invalid metrics')
			return _('指标参数无效');
		if (msg === 'invalid mounts')
			return _('挂载点参数无效');
		if (msg === 'invalid process filter')
			return _('进程过滤条件无效');
		if (msg === 'from/to must be valid epoch seconds and from < to')
			return _('时间范围无效：起始时间必须早于结束时间');
		if (msg === 'time span exceeds 366 days')
			return _('时间范围不能超过 366 天');
		if (msg === 'invalid resolution')
			return _('分辨率无效');
		if (msg === 'raw resolution is limited to 6 hours')
			return _('原始分辨率最多查询 6 小时');
		if (msg === '5m resolution is limited to 2 days')
			return _('5 分钟分辨率最多查询 2 天');
		if (msg === 'config object required')
			return _('缺少配置对象');
		if (msg === 'max_db_mb is smaller than the current database size')
			return _('数据库上限不能小于当前数据库大小');
		if (msg.indexOf(' out of range') >= 0) {
			if (details && details.min != null && details.max != null)
				return _('参数超出范围') + ' (' + details.min + '–' + details.max + ')';
			return _('参数超出范围');
		}
		return _('参数无效');
	}

	return msg || code || _('请求失败');
}

function warning_text(warning) {
	if (warning === 'E_ROOT_FREE_SPACE')
		return _('根分区剩余空间不足数据库上限的 2 倍');
	return '' + warning;
}

function fmt_input(ts) {
	var d = new Date(ts * 1000);

	return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
		'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function parse_input(value) {
	var t = new Date(value).getTime();

	return isNaN(t) ? 0 : Math.floor(t / 1000);
}

function fmt_kb(kb) {
	var n = Number(kb) || 0;

	if (n >= 1024 * 1024)
		return (n / 1024 / 1024).toFixed(1) + ' GB';
	if (n >= 1024)
		return (n / 1024).toFixed(1) + ' MB';
	return Math.round(n) + ' KB';
}

function fmt_bytes(bytes) {
	var n = Number(bytes) || 0;

	if (n >= 1024 * 1024 * 1024)
		return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
	if (n >= 1024 * 1024)
		return (n / 1024 / 1024).toFixed(2) + ' MB';
	if (n >= 1024)
		return (n / 1024).toFixed(1) + ' KB';
	return n + ' B';
}

function fmt_pct(value) {
	var n = Number(value);

	if (!isFinite(n))
		return '—';
	return (n >= 10 ? n.toFixed(1) : n.toFixed(2)) + '%';
}

function get_opt(name, fallback) {
	var value = null;

	try {
		value = uci.get('statedata', 'main', name);
	}
	catch (e) {
		return fallback;
	}

	if (value === null || value === undefined || value === '')
		return fallback;

	if (Array.isArray(value))
		return value.join(', ');

	return '' + value;
}

function get_tab() {
	var name = (window.location.hash || '').replace(/^#/, '');

	if (name !== 'realtime' && name !== 'settings' && name !== 'data')
		name = 'realtime';

	return name;
}

function tab_button(name, label) {
	return E('button', {
		'type': 'button',
		'class': 'sd-tab',
		'role': 'tab',
		'data-tab': name,
		'aria-selected': 'false',
		'aria-controls': 'sd-pane-' + name,
		'click': function(ev) {
			var target = '#' + name;

			ev.preventDefault();
			if (window.location.hash === target)
				activate(state.root, name);
			else
				window.location.hash = target;
		}
	}, label);
}

function card(title, children, cls) {
	return E('div', { 'class': 'sd-card' + (cls ? ' ' + cls : '') }, [
		title ? E('h3', { 'class': 'sd-panel-title' }, title) : null
	].concat(children || []));
}

function row(label, value) {
	return E('div', { 'class': 'sd-row' }, [
		E('span', { 'class': 'sd-row-label' }, label),
		E('span', { 'class': 'sd-row-value' }, value)
	]);
}

function kpi(title, value, hint) {
	return E('div', { 'class': 'sd-card sd-kpi' }, [
		E('div', { 'class': 'sd-kpi-title' }, title),
		E('div', { 'class': 'sd-kpi-value' }, value),
		E('div', { 'class': 'sd-kpi-hint sd-muted' }, hint)
	]);
}

function chart_box(id, title) {
	return E('div', { 'class': 'sd-card sd-chart-card' }, [
		E('div', { 'class': 'sd-chart-head' }, [
			E('h3', { 'class': 'sd-panel-title' }, title),
			E('span', { 'class': 'sd-chart-note sd-muted' }, '')
		]),
		E('div', { 'id': id, 'class': 'sd-chart' })
	]);
}

function style_node() {
	return E('style', { 'type': 'text/css' }, [
		'.sd-app{max-width:1180px}',
		'.sd-lead{opacity:.72;margin:-8px 0 18px 0}',
		'.sd-statusbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px 18px;padding:12px 14px;border:1px solid rgba(127,127,127,.32);border-radius:8px;background:rgba(127,127,127,.07);margin-bottom:18px}',
		'.sd-status-main{display:flex;align-items:center;gap:8px;min-width:220px}',
		'.sd-dot{width:9px;height:9px;border-radius:50%;display:inline-block;background:#8a8a8a;box-shadow:0 0 0 3px rgba(127,127,127,.15)}',
		'.sd-dot.ok{background:#2f9e44;box-shadow:0 0 0 3px rgba(47,158,68,.18)}',
		'.sd-dot.warn{background:#d68910;box-shadow:0 0 0 3px rgba(214,137,16,.18)}',
		'.sd-dot.bad{background:#c92a2a;box-shadow:0 0 0 3px rgba(201,42,42,.18)}',
		'.sd-status-meta{display:flex;flex-wrap:wrap;gap:4px 18px;font-size:13px;opacity:.8}',
		'.sd-statusbar .sd-spacer{flex:1 1 auto}',
		'.sd-tabs{display:flex;gap:2px;border-bottom:1px solid rgba(127,127,127,.32);margin-bottom:20px;overflow-x:auto}',
		'.sd-tab{appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:10px 20px;cursor:pointer;border-bottom:3px solid transparent;opacity:.7;white-space:nowrap}',
		'.sd-tab:hover{opacity:1;background:rgba(127,127,127,.07)}',
		'.sd-tab-active{opacity:1;border-bottom-color:#2b7de9;font-weight:600}',
		'.sd-tab:focus{outline:2px solid #2b7de9;outline-offset:-2px}',
		'.sd-pane{display:none}',
		'.sd-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-bottom:16px}',
		'.sd-card{border:1px solid rgba(127,127,127,.28);border-radius:8px;padding:16px;background:rgba(127,127,127,.05);min-width:0}',
		'.sd-kpi-title{font-size:13px;opacity:.7;margin-bottom:8px}',
		'.sd-kpi-value{font-size:30px;line-height:1.2;font-weight:600;font-variant-numeric:tabular-nums}',
		'.sd-kpi-hint{font-size:12px;margin-top:8px}',
		'.sd-muted{opacity:.62}',
		'.sd-panel-title{font-size:16px;font-weight:600;margin:0 0 10px 0}',
		'.sd-rows{display:grid;grid-template-columns:minmax(130px,1fr) minmax(120px,2fr);gap:0}',
		'.sd-row{display:contents}',
		'.sd-row-label,.sd-row-value{padding:7px 0;border-bottom:1px solid rgba(127,127,127,.18)}',
		'.sd-row-label{opacity:.72;padding-right:16px}',
		'.sd-row-value{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
		'.sd-disks{display:flex;flex-direction:column;gap:10px}',
		'.sd-disk-row{display:grid;grid-template-columns:minmax(90px,1fr) minmax(120px,2fr) minmax(150px,auto);gap:12px;align-items:center;font-size:13px}',
		'.sd-disk-name{overflow-wrap:anywhere}',
		'.sd-disk-bar{height:10px;border-radius:999px;background:rgba(127,127,127,.2);overflow:hidden}',
		'.sd-disk-fill{display:block;height:100%;background:#2b7de9;border-radius:999px}',
		'.sd-disk-text{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
		'.sd-settings-meta{margin-top:18px}',
		'.sd-note{font-size:13px;line-height:1.6;border-left:3px solid #2b7de9;padding:10px 12px;background:rgba(43,125,233,.08);border-radius:0 6px 6px 0;margin-top:14px}',
		'.sd-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px;align-items:center}',
		'.sd-btn{appearance:none;font:inherit;padding:6px 14px;border:1px solid rgba(127,127,127,.45);border-radius:5px;background:rgba(127,127,127,.08);color:inherit;cursor:pointer}',
		'.sd-btn:hover{background:rgba(127,127,127,.16)}',
		'.sd-btn:disabled{opacity:.45;cursor:not-allowed}',
		'.sd-btn-primary{border-color:#2b7de9;color:#2b7de9}',
		'.sd-btn-danger{border-color:#c92a2a;color:#c92a2a}',
		'.sd-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px 18px}',
		'.sd-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
		'.sd-field label{font-size:13px;opacity:.75}',
		'.sd-field input[type=number],.sd-field input[type=text],.sd-field input[type=datetime-local],.sd-field select{font:inherit;padding:6px 8px;border:1px solid rgba(127,127,127,.4);border-radius:5px;background:transparent;color:inherit;min-width:0}',
		'.sd-field input:focus,.sd-field select:focus{outline:2px solid #2b7de9;outline-offset:0}',
		'.sd-check{display:flex;align-items:center;gap:8px;font-size:14px;padding-top:22px}',
		'.sd-msg{font-size:13px;min-height:20px;margin-top:10px}',
		'.sd-msg.ok{color:#2f9e44}',
		'.sd-msg.bad{color:#c92a2a}',
		'.sd-chart-card{margin-bottom:16px;padding-bottom:8px}',
		'.sd-chart-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px}',
		'.sd-chart{width:100%;min-height:220px;overflow:hidden}',
		'.sd-table-wrap{overflow:auto;max-height:440px;border:1px solid rgba(127,127,127,.2);border-radius:6px}',
		'.sd-table{width:100%;border-collapse:collapse;font-size:13px;min-width:680px}',
		'.sd-table th,.sd-table td{text-align:left;padding:7px 9px;border-bottom:1px solid rgba(127,127,127,.16);vertical-align:top}',
		'.sd-table th{position:sticky;top:0;background:rgba(127,127,127,.12);font-weight:600;z-index:1}',
		'.sd-table td.sd-num{font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}',
		'.sd-table td.sd-cmd{max-width:360px;overflow-wrap:anywhere;opacity:.78}',
		'.sd-badge{display:inline-block;border:1px solid rgba(127,127,127,.4);border-radius:999px;padding:1px 8px;font-size:12px}',
		'.sd-toolbar{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:flex-end;margin-bottom:14px}',
		'.sd-toolbar .sd-field{min-width:150px}',
		'.sd-toolbar .sd-field.sd-wide{min-width:220px;flex:1 1 220px}',
		'@media(max-width:600px){.sd-kpi-value{font-size:24px}.sd-tab{padding:9px 14px}.sd-statusbar{align-items:flex-start}.sd-chart{min-height:180px}}'
	].join('\n'));
}

function activate(root, name) {
	var buttons, panes, i;

	if (!root)
		return;

	buttons = root.querySelectorAll('.sd-tab');
	for (i = 0; i < buttons.length; i++) {
		if (buttons[i].getAttribute('data-tab') === name) {
			buttons[i].setAttribute('aria-selected', 'true');
			buttons[i].className = 'sd-tab sd-tab-active';
		}
		else {
			buttons[i].setAttribute('aria-selected', 'false');
			buttons[i].className = 'sd-tab';
		}
	}

	panes = root.querySelectorAll('.sd-pane');
	for (i = 0; i < panes.length; i++)
		panes[i].style.display = panes[i].id === 'sd-pane-' + name ? '' : 'none';

	state.activeTab = name;

	window.setTimeout(function() {
		resize_charts();
		if (name === 'settings' && !state.settingsLoaded && !state.settingsLoading)
			load_settings();
		if (name === 'data' && !state.dataInited) {
			state.dataInited = true;
			init_data_defaults();
			run_query();
		}
	}, 30);
}

function on_hash_change() {
	activate(state.root, get_tab());
}

window.addEventListener('hashchange', on_hash_change);

function destroy_chart(key) {
	if (state.charts[key]) {
		try {
			state.charts[key].destroy();
		}
		catch (e) {
		}
		state.charts[key] = null;
	}
}

function make_chart(key, el, series, data, height) {
	if (!el)
		return null;

	destroy_chart(key);

	if (typeof uPlot === 'undefined') {
		el.textContent = _('图表组件未加载，请刷新页面重试。');
		return null;
	}

	var width = el.clientWidth || 640;

	if (width < 260)
		width = 640;

	var opts = {
		width: width,
		height: height || 220,
		scales: { x: { time: true } },
		axes: [
			{
				stroke: '#888',
				grid: { stroke: 'rgba(127,127,127,.16)' },
				ticks: { stroke: 'rgba(127,127,127,.28)' }
			},
			{
				stroke: '#888',
				grid: { stroke: 'rgba(127,127,127,.16)' },
				ticks: { stroke: 'rgba(127,127,127,.28)' },
				size: 54
			}
		],
		legend: { show: true, live: true },
		cursor: { drag: { x: true, y: false } },
		series: [ { label: _('时间') } ].concat(series)
	};

	try {
		state.charts[key] = new uPlot(opts, data, el);
	}
	catch (e) {
		el.textContent = _('图表初始化失败。');
		return null;
	}

	return state.charts[key];
}

function resize_charts() {
	var name, chart, el;

	for (name in state.charts) {
		chart = state.charts[name];
		if (!chart || !chart.root)
			continue;
		el = chart.root;
		if (el.clientWidth > 0) {
			try {
				chart.setSize({ width: el.clientWidth, height: chart.height });
			}
			catch (e) {
			}
		}
	}
}

window.addEventListener('resize', function() {
	window.setTimeout(resize_charts, 80);
});

function schedule_poll(delay) {
	if (state.pollTimer)
		window.clearTimeout(state.pollTimer);

	state.pollTimer = window.setTimeout(poll_realtime, delay);
}

function poll_realtime() {
	if (document.hidden) {
		schedule_poll(state.realtimeInterval * 1000);
		return;
	}

	if (state.inflight)
		return;

	state.inflight = true;
	callRealtime().then(function(res) {
		state.inflight = false;

		if (!res || res.error || res.ts == null) {
			state.failures++;
			if (state.refs.realtime_msg)
				state.refs.realtime_msg.textContent = _('暂时无法获取实时数据，正在重试…');
			schedule_poll(Math.min(30000, state.realtimeInterval * 1000 * Math.pow(2, Math.min(state.failures, 4))));
			return;
		}

		state.failures = 0;
		apply_live(res);
		schedule_poll(state.realtimeInterval * 1000);
	}, function() {
		state.inflight = false;
		state.failures++;
		if (state.refs.realtime_msg)
			state.refs.realtime_msg.textContent = _('后端请求失败，正在重试…');
		schedule_poll(Math.min(30000, state.realtimeInterval * 1000 * Math.pow(2, Math.min(state.failures, 4))));
	});
}

function apply_live(res) {
	var cpu = res.cpu || {};
	var mem = res.memory || {};
	var disks = res.disks || [];
	var memPct = mem.total > 0 ? (mem.used / mem.total) * 100 : 0;
	var rootDisk = null;
	var i;

	state.lastLive = res;

	for (i = 0; i < disks.length; i++)
		if (disks[i].mount === '/')
			rootDisk = disks[i];

	if (state.refs.kpi_cpu)
		state.refs.kpi_cpu.textContent = fmt_pct(cpu.usage);
	if (state.refs.kpi_cpu_hint)
		state.refs.kpi_cpu_hint.textContent = (cpu.cores || 1) + _(' 核 · Load ') +
			(Number(cpu.load1) || 0).toFixed(2);

	if (state.refs.kpi_mem)
		state.refs.kpi_mem.textContent = fmt_pct(memPct);
	if (state.refs.kpi_mem_hint)
		state.refs.kpi_mem_hint.textContent = fmt_kb(mem.used) + ' / ' + fmt_kb(mem.total) +
			(mem.swap_total > 0 ? ' · Swap ' + fmt_kb(mem.swap_used) : '');

	if (state.refs.kpi_disk)
		state.refs.kpi_disk.textContent = rootDisk ? fmt_pct(rootDisk.used_pct) : '—';
	if (state.refs.kpi_disk_hint)
		state.refs.kpi_disk_hint.textContent = rootDisk
			? fmt_kb(rootDisk.free_kb) + _(' 可用')
			: _('未检测到根挂载点');

	if (state.refs.kpi_proc)
		state.refs.kpi_proc.textContent = res.proc_count != null ? '' + res.proc_count : '—';
	if (state.refs.kpi_proc_hint)
		state.refs.kpi_proc_hint.textContent = res.truncated
			? _('列表已截断，仅显示 Top 进程')
			: _('当前进程总数');

	render_disks(disks);
	state.liveProcesses = res.processes || [];
	render_processes();

	push_ring(res.ts, cpu.usage, memPct);
	update_realtime_chart();

	if (state.refs.realtime_msg)
		state.refs.realtime_msg.textContent = '';

	if (state.refs.status_dot && state.refs.status_text) {
		if (res.stale || res.status === 'stale') {
			state.refs.status_dot.className = 'sd-dot warn';
			state.refs.status_text.textContent = _('采集器心跳已过期');
		}
		else if (res.status === 'error' || res.error) {
			state.refs.status_dot.className = 'sd-dot warn';
			state.refs.status_text.textContent = _('采集器报告错误');
		}
		else {
			state.refs.status_dot.className = 'sd-dot ok';
			state.refs.status_text.textContent = _('采集器运行中');
		}
	}
	if (state.refs.status_last)
		state.refs.status_last.textContent = fmt_ts(res.ts);
}

function push_ring(ts, cpu, mem) {
	var t = Number(ts);

	if (!t || !isFinite(t))
		return;

	if (state.ring.ts.length && t <= state.ring.ts[state.ring.ts.length - 1])
		return;

	state.ring.ts.push(t);
	state.ring.cpu.push(Number(cpu) || 0);
	state.ring.mem.push(Number(mem) || 0);

	while (state.ring.ts.length > 1 && t - state.ring.ts[0] > 300) {
		state.ring.ts.shift();
		state.ring.cpu.shift();
		state.ring.mem.shift();
	}
}

function update_realtime_chart() {
	var el = state.refs.chart_realtime;
	var data;

	if (!el || state.ring.ts.length < 2)
		return;

	data = [ state.ring.ts, state.ring.cpu, state.ring.mem ];

	if (state.charts.realtime) {
		try {
			state.charts.realtime.setData(data);
			return;
		}
		catch (e) {
			destroy_chart('realtime');
		}
	}

	make_chart('realtime', el, [
		{ label: _('CPU %'), stroke: COLORS[0], width: 2, spanGaps: true },
		{ label: _('内存 %'), stroke: COLORS[1], width: 2, spanGaps: true }
	], data, 230);
}

function render_disks(disks) {
	var box = state.refs.disks;

	if (!box)
		return;

	while (box.firstChild)
		box.removeChild(box.firstChild);

	if (!disks.length) {
		box.appendChild(E('div', { 'class': 'sd-muted' }, _('未检测到挂载点。')));
		return;
	}

	disks.forEach(function(d) {
		box.appendChild(E('div', { 'class': 'sd-disk-row' }, [
			E('span', { 'class': 'sd-disk-name' }, d.mount),
			E('span', { 'class': 'sd-disk-bar', 'aria-hidden': 'true' }, [
				E('span', {
					'class': 'sd-disk-fill',
					'style': 'width:' + Math.max(0, Math.min(100, Number(d.used_pct) || 0)) + '%'
				})
			]),
			E('span', { 'class': 'sd-disk-text' }, fmt_pct(d.used_pct) + ' · ' +
				fmt_kb(d.free_kb) + _(' 可用'))
		]));
	});
}

function render_processes() {
	var tbody = state.refs.proc_body;
	var count = state.refs.proc_count;
	var filterEl = state.refs.proc_filter;
	var sortEl = state.refs.proc_sort;
	var filter = filterEl ? filterEl.value.trim().toLowerCase() : '';
	var sort = sortEl ? sortEl.value : 'cpu';
	var list = state.liveProcesses.slice();
	var shown = 0;

	if (!tbody)
		return;

	list = list.filter(function(p) {
		if (!filter)
			return true;
		return ('' + p.pid).indexOf(filter) >= 0 ||
			('' + (p.name || '')).toLowerCase().indexOf(filter) >= 0 ||
			('' + (p.cmd || '')).toLowerCase().indexOf(filter) >= 0;
	});

	list.sort(function(a, b) {
		if (sort === 'mem')
			return (Number(b.rss_kb) || 0) - (Number(a.rss_kb) || 0);
		if (sort === 'pid')
			return (Number(a.pid) || 0) - (Number(b.pid) || 0);
		return (Number(b.cpu_pct) || 0) - (Number(a.cpu_pct) || 0);
	});

	while (tbody.firstChild)
		tbody.removeChild(tbody.firstChild);

	list.slice(0, 200).forEach(function(p) {
		shown++;
		tbody.appendChild(E('tr', {}, [
			E('td', { 'class': 'sd-num' }, '' + p.pid),
			E('td', {}, p.name || '—'),
			E('td', { 'class': 'sd-cmd' }, p.cmd || '—'),
			E('td', { 'class': 'sd-num' }, fmt_pct(p.cpu_pct)),
			E('td', { 'class': 'sd-num' }, fmt_kb(p.rss_kb)),
			E('td', { 'class': 'sd-num' }, fmt_pct(p.mem_pct)),
			E('td', {}, p.state || '—')
		]));
	});

	if (count)
		count.textContent = _('显示 ') + shown + ' / ' + list.length + _(' 个匹配进程');
}

function update_status() {
	if (state.refs.status_text)
		state.refs.status_text.textContent = _('正在检测…');
	if (state.refs.status_dot)
		state.refs.status_dot.className = 'sd-dot warn';

	return callStatus().then(function(res) {
		var last = res.last_sample || null;
		var age = last ? (Math.floor(Date.now() / 1000) - last) : null;
		var fresh = res.running === true;

		if (state.refs.status_dot)
			state.refs.status_dot.className = 'sd-dot ' + (fresh ? 'ok' : (last ? 'warn' : 'bad'));
		if (state.refs.status_text)
			state.refs.status_text.textContent = fresh
				? _('采集器运行中')
				: (last ? _('采集器心跳已过期') : _('采集器未运行'));
		if (state.refs.status_last)
			state.refs.status_last.textContent = last
				? fmt_ts(last) + (age !== null ? ' · ' + age + _(' 秒前') : '')
				: _('暂无数据');
		if (state.refs.status_version)
			state.refs.status_version.textContent = res.version || '—';
		if (state.refs.status_db)
			state.refs.status_db.textContent = res.db_path || '/etc/statedata/statedata.db';
		if (state.refs.status_size)
			state.refs.status_size.textContent = fmt_bytes(res.db_size || 0);
		if (state.refs.status_wal)
			state.refs.status_wal.textContent = fmt_bytes(res.wal_size || 0);
		if (state.refs.status_pid)
			state.refs.status_pid.textContent = res.pid != null ? '' + res.pid : '—';
		if (state.refs.status_uptime)
			state.refs.status_uptime.textContent = fmt_uptime(res.uptime);
		if (state.refs.status_error)
			state.refs.status_error.textContent = res.last_error || '—';
		if (state.refs.status_earliest)
			state.refs.status_earliest.textContent = fmt_ts(res.earliest);
		if (state.refs.status_latest)
			state.refs.status_latest.textContent = fmt_ts(res.latest);
		if (state.refs.status_counts) {
			var c = res.counts || {};
			state.refs.status_counts.textContent = _('系统样本 ') + (c.samples || 0) +
				_(' · 磁盘样本 ') + (c.disk || 0) + _(' · 进程样本 ') + (c.process || 0);
		}
	}).catch(function() {
		if (state.refs.status_dot)
			state.refs.status_dot.className = 'sd-dot bad';
		if (state.refs.status_text)
			state.refs.status_text.textContent = _('后端不可用');
		if (state.refs.status_last)
			state.refs.status_last.textContent = '—';
		if (state.refs.status_version)
			state.refs.status_version.textContent = '—';
		[ 'status_wal', 'status_pid', 'status_uptime', 'status_error', 'status_earliest', 'status_latest' ]
			.forEach(function(key) {
				if (state.refs[key])
					state.refs[key].textContent = '—';
			});
	});
}

function load_settings() {
	var msg = state.refs.settings_msg;

	if (state.settingsLoading)
		return Promise.resolve();

	state.settingsLoading = true;

	if (msg) {
		msg.className = 'sd-msg';
		msg.textContent = _('正在读取设置…');
	}

	return callSettingsGet().then(function(res) {
		state.settingsLoading = false;

		if (!res || res.error) {
			if (msg) {
				msg.className = 'sd-msg bad';
				msg.textContent = _('读取设置失败：') + (res && res.error ? api_error_text(res.error) : 'E_DB');
			}
			return;
		}

		state.settingsLoaded = true;
		state.realtimeInterval = Number(res.config.realtime_interval) || 2;
		fill_settings(res);
		if (msg) {
			msg.className = 'sd-msg';
			msg.textContent = '';
		}
	}).catch(function() {
		state.settingsLoading = false;
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('读取设置失败。');
		}
	});
}

function set_input(name, value) {
	var el = state.refs[name];

	if (!el)
		return;

	if (el.type === 'checkbox')
		el.checked = !!value;
	else
		el.value = value == null ? '' : '' + value;
}

function fill_settings(res) {
	var cfg = res.config || {};
	var mounts = Array.isArray(cfg.mounts) ? cfg.mounts.join(', ') : (cfg.mounts || '/');
	var i;

	set_input('set_enabled', cfg.enabled);
	set_input('set_realtime', cfg.realtime_interval);
	set_input('set_system', cfg.system_interval);
	set_input('set_process', cfg.process_interval);
	set_input('set_flush', cfg.flush_interval);
	set_input('set_retention', cfg.retention_days);
	set_input('set_maxdb', cfg.max_db_mb);
	set_input('set_topcpu', cfg.top_cpu);
	set_input('set_topmem', cfg.top_mem);
	set_input('set_mounts', mounts);

	if (state.refs.set_db_size)
		state.refs.set_db_size.textContent = fmt_bytes(res.db_size || 0);
	if (state.refs.set_db_path)
		state.refs.set_db_path.textContent = res.db_path || '/etc/statedata/statedata.db';
	if (state.refs.set_root_free)
		state.refs.set_root_free.textContent = fmt_kb(res.root_free_kb || 0);
	if (state.refs.set_wal)
		state.refs.set_wal.textContent = fmt_bytes(res.wal_size || 0);
	if (state.refs.set_earliest)
		state.refs.set_earliest.textContent = fmt_ts(res.earliest);
	if (state.refs.set_latest)
		state.refs.set_latest.textContent = fmt_ts(res.latest);
	if (state.refs.set_estimate)
		state.refs.set_estimate.textContent = res.estimated_days != null
			? _('约') + ' ' + res.estimated_days + ' ' + _('天') : '—';

	var list = state.refs.mount_list;
	if (list) {
		while (list.firstChild)
			list.removeChild(list.firstChild);
		(res.mounts || []).forEach(function(m) {
			list.appendChild(E('option', { 'value': m.mount }, m.mount + ' · ' + fmt_kb(m.free_kb) + _(' 可用')));
		});
	}

	if (state.refs.set_defaults)
		state.refs.set_defaults.textContent = _('默认值：实时 2 秒 · 系统 30 秒 · 进程 60 秒 · 保留 30 天 · 200 MB');
}

function read_int(name, fallback) {
	var el = state.refs[name];
	var n = el ? parseInt(el.value, 10) : NaN;

	return isNaN(n) ? fallback : n;
}

function save_settings() {
	var msg = state.refs.settings_msg;
	var mounts = state.refs.set_mounts ? state.refs.set_mounts.value.split(/[,\s]+/) : [ '/' ];
	var config = {
		enabled: state.refs.set_enabled ? state.refs.set_enabled.checked : true,
		realtime_interval: read_int('set_realtime', 2),
		system_interval: read_int('set_system', 30),
		process_interval: read_int('set_process', 60),
		flush_interval: read_int('set_flush', 60),
		retention_days: read_int('set_retention', 30),
		max_db_mb: read_int('set_maxdb', 200),
		top_cpu: read_int('set_topcpu', 10),
		top_mem: read_int('set_topmem', 10),
		mounts: mounts.filter(function(m) { return m.trim() !== ''; })
	};

	if (!config.mounts.length) {
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('至少需要一个监控挂载点。');
		}
		return;
	}

	if (msg) {
		msg.className = 'sd-msg';
		msg.textContent = _('正在保存…');
	}

	callSettingsSet(config).then(function(res) {
		if (!res || res.error) {
			if (msg) {
				msg.className = 'sd-msg bad';
				msg.textContent = _('保存失败：') + (res && res.error ? api_error_text(res.error) : 'E_DB');
			}
			return;
		}

		state.realtimeInterval = Number(res.config.realtime_interval) || 2;
		if (msg) {
			msg.className = 'sd-msg ok';
			msg.textContent = _('已保存。') + (res.restart ? _('采集服务已按新配置重启。') : '');
			if (res.warnings && res.warnings.length) {
				msg.className = 'sd-msg bad';
				msg.textContent += ' ' + res.warnings.map(warning_text).join(' ');
			}
		}
		update_status();
	}).catch(function() {
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('保存失败。');
		}
	});
}

function init_data_defaults() {
	var params = new URLSearchParams(window.location.search);
	var now = Math.floor(Date.now() / 1000);
	var from = parseInt(params.get('from'), 10);
	var to = parseInt(params.get('to'), 10);

	if (!from || !to || from >= to) {
		from = now - 6 * 3600;
		to = now;
	}

	set_input('data_from', fmt_input(from));
	set_input('data_to', fmt_input(to));
	set_input('data_process', params.get('process') || '');
	set_input('data_mounts', params.get('mounts') || '');
	set_input('data_limit', params.get('limit') || '2000');

	var metrics = (params.get('metrics') || 'cpu,memory').split(',');
	set_input('data_cpu', metrics.indexOf('cpu') >= 0);
	set_input('data_memory', metrics.indexOf('memory') >= 0);
	set_input('data_disk', metrics.indexOf('disk') >= 0);
	set_input('data_proc', metrics.indexOf('process') >= 0);

	var resolution = params.get('resolution') || 'auto';
	if ([ 'auto', 'raw', '5m', '1h' ].indexOf(resolution) < 0)
		resolution = 'auto';
	if (state.refs.data_resolution)
		state.refs.data_resolution.value = resolution;

	clear_data_views();
}

function selected_metrics() {
	var out = [];

	if (state.refs.data_cpu && state.refs.data_cpu.checked)
		out.push('cpu');
	if (state.refs.data_memory && state.refs.data_memory.checked)
		out.push('memory');
	if (state.refs.data_disk && state.refs.data_disk.checked)
		out.push('disk');
	if (state.refs.data_proc && state.refs.data_proc.checked)
		out.push('process');

	return out;
}

function update_url(params) {
	try {
		var url = new URL(window.location.href);

		for (var key in params) {
			if (params[key] == null || params[key] === '')
				url.searchParams.delete(key);
			else
				url.searchParams.set(key, params[key]);
		}
		window.history.replaceState(null, '', url.toString());
	}
	catch (e) {
	}
}

function run_query() {
	var msg = state.refs.data_msg;
	var from = parse_input(state.refs.data_from ? state.refs.data_from.value : '');
	var to = parse_input(state.refs.data_to ? state.refs.data_to.value : '');
	var metrics = selected_metrics();
	var mounts = state.refs.data_mounts ? state.refs.data_mounts.value.trim() : '';
	var process = state.refs.data_process ? state.refs.data_process.value.trim() : '';
	var resolution = state.refs.data_resolution ? state.refs.data_resolution.value : 'auto';
	var limit = read_int('data_limit', 2000);

	if (state.queryBusy)
		return;

	if (!from || !to || from >= to) {
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('请选择有效的开始和结束时间。');
		}
		return;
	}

	if (!metrics.length) {
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('至少选择一个指标。');
		}
		return;
	}

	state.queryBusy = true;
	if (msg) {
		msg.className = 'sd-msg';
		msg.textContent = _('正在查询…');
	}

	update_url({
		from: from,
		to: to,
		metrics: metrics.join(','),
		mounts: mounts,
		process: process,
		resolution: resolution,
		limit: limit
	});

	callHistory(from, to, metrics.join(','), mounts, process, resolution, limit).then(function(res) {
		state.queryBusy = false;

		if (!res || res.error) {
			if (msg) {
				msg.className = 'sd-msg bad';
				msg.textContent = _('查询失败：') + (res && res.error ? api_error_text(res.error) : 'E_DB');
			}
			clear_data_views();
			return;
		}

		if (msg) {
			msg.className = 'sd-msg ok';
			msg.textContent = _('查询完成：') + res.timestamps.length + _(' 个时间点，分辨率 ') + res.resolution +
				(res.truncated ? _('（已截断）') : '');
		}

		render_data(res);
	}).catch(function() {
		state.queryBusy = false;
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('查询失败。');
		}
	});
}

function clear_data_views() {
	[ 'data_cpu_chart', 'data_mem_chart', 'data_disk_chart', 'data_proc_cpu_chart', 'data_proc_mem_chart' ]
		.forEach(function(key) {
			var el = state.refs[key];
			if (el) {
				destroy_chart(key);
				while (el.firstChild)
					el.removeChild(el.firstChild);
			}
		});

	var tbody = state.refs.data_proc_body;
	if (tbody) {
		while (tbody.firstChild)
			tbody.removeChild(tbody.firstChild);
	}

	if (state.refs.data_proc_note)
		state.refs.data_proc_note.textContent = '';

	[ 'data_cpu_chart', 'data_mem_chart', 'data_disk_chart', 'data_proc_cpu_chart', 'data_proc_mem_chart' ]
		.forEach(function(key) {
			show_chart_card(key, false);
		});
}

function show_chart_card(key, visible) {
	var card = state.refs[key + '_card'];
	if (card)
		card.style.display = visible ? '' : 'none';
}

function render_data(res) {
	var ts = res.timestamps || [];
	var series = res.series || {};
	var i;

	clear_data_views();

	show_chart_card('data_cpu_chart', !!series.cpu);
	show_chart_card('data_mem_chart', !!series.memory);
	show_chart_card('data_disk_chart', !!series.disk);
	show_chart_card('data_proc_cpu_chart', !!series.process && series.process.length > 0);
	show_chart_card('data_proc_mem_chart', !!series.process && series.process.length > 0);

	if (series.cpu && ts.length) {
		var cpuSeries = [];
		var cpuData = [ ts ];
		series.cpu.forEach(function(s, idx) {
			cpuSeries.push({ label: s.label || _('CPU %'), stroke: COLORS[idx % COLORS.length], width: 2, spanGaps: true });
			cpuData.push(s.data || []);
		});
		make_chart('data_cpu_chart', state.refs.data_cpu_chart, cpuSeries, cpuData, 230);
	}

	if (series.memory && ts.length) {
		var memSeries = [];
		var memData = [ ts ];
		series.memory.forEach(function(s, idx) {
			memSeries.push({ label: s.label || _('内存'), stroke: COLORS[idx % COLORS.length], width: 2, spanGaps: true });
			memData.push(s.data || []);
		});
		make_chart('data_mem_chart', state.refs.data_mem_chart, memSeries, memData, 230);
	}

	if (series.disk && ts.length) {
		var diskSeries = [];
		var diskData = [ ts ];
		var di = 0;
		for (var mount in series.disk) {
			var arr = series.disk[mount];
			for (var j = 0; j < arr.length; j++) {
				diskSeries.push({ label: mount + ' · ' + (arr[j].label || _('使用率')), stroke: COLORS[di % COLORS.length], width: 2, spanGaps: true });
				diskData.push(arr[j].data || []);
				di++;
			}
		}
		make_chart('data_disk_chart', state.refs.data_disk_chart, diskSeries, diskData, 230);
	}

	if (series.process && series.process.length && ts.length) {
		var procCpuSeries = [];
		var procCpuData = [ ts ];
		var procMemSeries = [];
		var procMemData = [ ts ];

		series.process.forEach(function(p, idx) {
			var label = p.name + ' (' + p.pid + ')';
			procCpuSeries.push({ label: label + ' CPU%', stroke: COLORS[idx % COLORS.length], width: 1.5, spanGaps: true });
			procCpuData.push(p.cpu_pct || []);
			procMemSeries.push({ label: label + ' RSS', stroke: COLORS[idx % COLORS.length], width: 1.5, spanGaps: true });
			procMemData.push(p.rss_kb || []);
		});

		make_chart('data_proc_cpu_chart', state.refs.data_proc_cpu_chart, procCpuSeries, procCpuData, 260);
		make_chart('data_proc_mem_chart', state.refs.data_proc_mem_chart, procMemSeries, procMemData, 260);
	}

	render_data_processes(series.process || []);
	window.setTimeout(resize_charts, 50);
}

function last_value(arr) {
	if (!arr)
		return null;
	for (var i = arr.length - 1; i >= 0; i--)
		if (arr[i] != null)
			return arr[i];
	return null;
}

function render_data_processes(list) {
	var tbody = state.refs.data_proc_body;
	var note = state.refs.data_proc_note;

	if (!tbody)
		return;

	while (tbody.firstChild)
		tbody.removeChild(tbody.firstChild);

	if (!list.length) {
		if (note)
			note.textContent = _('未匹配到进程历史；只有进入 Top N 的进程才会保存历史。');
		return;
	}

	if (note)
		note.textContent = _('显示 ') + list.length + _(' 个进程（Top N 历史，进程 CPU 为单核 100% 口径）');

	list.forEach(function(p) {
		tbody.appendChild(E('tr', {}, [
			E('td', { 'class': 'sd-num' }, '' + p.pid),
			E('td', {}, p.name || '—'),
			E('td', { 'class': 'sd-cmd' }, p.cmd || '—'),
			E('td', { 'class': 'sd-num' }, fmt_pct(last_value(p.cpu_pct))),
			E('td', { 'class': 'sd-num' }, fmt_kb(last_value(p.rss_kb)))
		]));
	});
}

function clear_history() {
	var msg = state.refs.data_msg;

	if (!window.confirm(_('确定清空全部历史数据？此操作不可恢复。')))
		return;

	if (msg) {
		msg.className = 'sd-msg';
		msg.textContent = _('正在清空…');
	}

	callClear().then(function(res) {
		if (!res || res.error) {
			if (msg) {
				msg.className = 'sd-msg bad';
				msg.textContent = _('清空失败：') + (res && res.error ? api_error_text(res.error) : 'E_DB');
			}
			return;
		}

		if (msg) {
			msg.className = 'sd-msg ok';
			msg.textContent = _('已清空历史：系统 ') + (res.deleted ? res.deleted.samples : 0) +
				_(' 条，磁盘 ') + (res.deleted ? res.deleted.disk : 0) +
				_(' 条，进程 ') + (res.deleted ? res.deleted.process : 0) + _(' 条。');
		}

		update_status();
		clear_data_views();
	}).catch(function() {
		if (msg) {
			msg.className = 'sd-msg bad';
			msg.textContent = _('清空失败。');
		}
	});
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('statedata').catch(function() { return null; }),
			load_uplot()
		]);
	},

	render: function() {
		var root;
		var realtime, settings, data;

		state.refs = {};

		var refs = state.refs;

		refs.kpi_cpu = E('div', { 'class': 'sd-kpi-value' }, '—');
		refs.kpi_cpu_hint = E('div', { 'class': 'sd-kpi-hint sd-muted' }, _('等待数据'));
		refs.kpi_mem = E('div', { 'class': 'sd-kpi-value' }, '—');
		refs.kpi_mem_hint = E('div', { 'class': 'sd-kpi-hint sd-muted' }, _('等待数据'));
		refs.kpi_disk = E('div', { 'class': 'sd-kpi-value' }, '—');
		refs.kpi_disk_hint = E('div', { 'class': 'sd-kpi-hint sd-muted' }, _('等待数据'));
		refs.kpi_proc = E('div', { 'class': 'sd-kpi-value' }, '—');
		refs.kpi_proc_hint = E('div', { 'class': 'sd-kpi-hint sd-muted' }, _('等待数据'));

		refs.status_dot = E('span', { 'class': 'sd-dot warn', 'aria-hidden': 'true' });
		refs.status_text = E('strong', {}, _('正在检测…'));
		refs.status_last = E('span', {}, _('暂无数据'));
		refs.status_version = E('span', {}, '—');
		refs.status_db = E('span', {}, '/etc/statedata/statedata.db');
		refs.status_size = E('span', {}, '0 B');
		refs.status_wal = E('span', {}, '0 B');
		refs.status_pid = E('span', {}, '—');
		refs.status_uptime = E('span', {}, '—');
		refs.status_error = E('span', {}, '—');
		refs.status_earliest = E('span', {}, '—');
		refs.status_latest = E('span', {}, '—');
		refs.status_counts = E('span', {}, '');

		refs.chart_realtime = E('div', { 'id': 'sd-chart-realtime', 'class': 'sd-chart' });
		refs.disks = E('div', { 'class': 'sd-disks' });
		refs.realtime_msg = E('div', { 'class': 'sd-msg' }, '');
		refs.proc_filter = E('input', { 'type': 'text', 'placeholder': _('过滤名称 / 命令行 / PID') });
		refs.proc_sort = E('select', {}, [
			E('option', { 'value': 'cpu' }, _('按 CPU 排序')),
			E('option', { 'value': 'mem' }, _('按内存排序')),
			E('option', { 'value': 'pid' }, _('按 PID 排序'))
		]);
		refs.proc_count = E('div', { 'class': 'sd-muted' }, _('显示 0 / 0 个匹配进程'));
		refs.proc_body = E('tbody', {});

		refs.proc_filter.addEventListener('input', render_processes);
		refs.proc_sort.addEventListener('change', render_processes);

		realtime = E('div', {
			'id': 'sd-pane-realtime',
			'class': 'sd-pane',
			'role': 'tabpanel',
			'aria-labelledby': 'sd-tab-realtime'
		}, [
			E('div', { 'class': 'sd-grid' }, [
				E('div', { 'class': 'sd-card sd-kpi' }, [
					E('div', { 'class': 'sd-kpi-title' }, _('CPU 使用率')),
					refs.kpi_cpu, refs.kpi_cpu_hint
				]),
				E('div', { 'class': 'sd-card sd-kpi' }, [
					E('div', { 'class': 'sd-kpi-title' }, _('内存使用率')),
					refs.kpi_mem, refs.kpi_mem_hint
				]),
				E('div', { 'class': 'sd-card sd-kpi' }, [
					E('div', { 'class': 'sd-kpi-title' }, _('根分区使用率')),
					refs.kpi_disk, refs.kpi_disk_hint
				]),
				E('div', { 'class': 'sd-card sd-kpi' }, [
					E('div', { 'class': 'sd-kpi-title' }, _('进程数')),
					refs.kpi_proc, refs.kpi_proc_hint
				])
			]),
			E('div', { 'class': 'sd-card sd-chart-card' }, [
				E('div', { 'class': 'sd-chart-head' }, [
					E('h3', { 'class': 'sd-panel-title' }, _('最近 5 分钟 CPU / 内存')),
					E('span', { 'class': 'sd-chart-note sd-muted' }, _('浏览器本地时间'))
				]),
				refs.chart_realtime,
				refs.realtime_msg
			]),
			E('div', { 'class': 'sd-card' }, [
				E('h3', { 'class': 'sd-panel-title' }, _('挂载点使用率')),
				refs.disks
			]),
			E('div', { 'class': 'sd-card' }, [
				E('div', { 'class': 'sd-toolbar' }, [
					E('div', { 'class': 'sd-field sd-wide' }, [
						E('label', { 'for': 'sd-proc-filter' }, _('进程过滤')),
						refs.proc_filter
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', { 'for': 'sd-proc-sort' }, _('排序')),
						refs.proc_sort
					])
				]),
				E('div', { 'class': 'sd-table-wrap' }, [
					E('table', { 'class': 'sd-table' }, [
						E('thead', {}, [
							E('tr', {}, [
								E('th', {}, 'PID'),
								E('th', {}, _('名称')),
								E('th', {}, _('命令行')),
								E('th', {}, _('CPU %（单核）')),
								E('th', {}, _('内存 RSS')),
								E('th', {}, _('内存 %')),
								E('th', {}, _('状态'))
							])
						]),
						refs.proc_body
					])
				]),
				refs.proc_count
			])
		]);

		refs.settings_msg = E('div', { 'class': 'sd-msg' }, '');
		refs.set_enabled = E('input', { 'type': 'checkbox' });
		refs.set_realtime = E('input', { 'type': 'number', 'min': '1', 'max': '10' });
		refs.set_system = E('input', { 'type': 'number', 'min': '10', 'max': '300' });
		refs.set_process = E('input', { 'type': 'number', 'min': '10', 'max': '600' });
		refs.set_flush = E('input', { 'type': 'number', 'min': '30', 'max': '600' });
		refs.set_retention = E('input', { 'type': 'number', 'min': '1', 'max': '365' });
		refs.set_maxdb = E('input', { 'type': 'number', 'min': '5', 'max': '2048' });
		refs.set_topcpu = E('input', { 'type': 'number', 'min': '3', 'max': '50' });
		refs.set_topmem = E('input', { 'type': 'number', 'min': '3', 'max': '50' });
		refs.set_mounts = E('input', { 'type': 'text', 'placeholder': '/, /mnt/data' });
		refs.mount_list = E('datalist', { 'id': 'sd-mount-list' });
		refs.set_mounts.setAttribute('list', 'sd-mount-list');
		refs.set_db_size = E('span', {}, '—');
		refs.set_db_path = E('span', {}, '/etc/statedata/statedata.db');
		refs.set_root_free = E('span', {}, '—');
		refs.set_wal = E('span', {}, '—');
		refs.set_earliest = E('span', {}, '—');
		refs.set_latest = E('span', {}, '—');
		refs.set_estimate = E('span', {}, '—');
		refs.set_defaults = E('div', { 'class': 'sd-note' }, '');

		settings = E('div', {
			'id': 'sd-pane-settings',
			'class': 'sd-pane',
			'role': 'tabpanel',
			'aria-labelledby': 'sd-tab-settings'
		}, [
			E('form', {
				'class': 'sd-card',
				'submit': function(ev) {
					ev.preventDefault();
					save_settings();
				}
			}, [
				E('h3', { 'class': 'sd-panel-title' }, _('采样与保留')),
				E('div', { 'class': 'sd-check' }, [ refs.set_enabled, E('label', {}, _('启用采集服务')) ]),
				E('div', { 'class': 'sd-form' }, [
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('实时刷新间隔（秒，1–10）')), refs.set_realtime
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('系统采样间隔（秒，10–300）')), refs.set_system
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('进程采样间隔（秒，10–600）')), refs.set_process
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('落盘间隔（秒，30–600）')), refs.set_flush
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('历史保留（天，1–365）')), refs.set_retention
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('数据库上限（MB，5–2048）')), refs.set_maxdb
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('Top CPU 进程（3–50）')), refs.set_topcpu
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('Top 内存进程（3–50）')), refs.set_topmem
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('监控挂载点（逗号分隔）')), refs.set_mounts, refs.mount_list
					])
				]),
				E('div', { 'class': 'sd-rows sd-settings-meta' }, [
					row(_('数据库'), refs.set_db_path),
					row(_('数据库大小'), refs.set_db_size),
					row(_('WAL 大小'), refs.set_wal),
					row(_('根分区可用'), refs.set_root_free),
					row(_('最早样本'), refs.set_earliest),
					row(_('最新样本'), refs.set_latest),
					row(_('预计可保存'), refs.set_estimate)
				]),
				refs.set_defaults,
				E('div', { 'class': 'sd-actions' }, [
					E('button', { 'type': 'submit', 'class': 'sd-btn sd-btn-primary' }, _('保存设置')),
					E('button', {
						'type': 'button',
						'class': 'sd-btn',
						'click': function(ev) {
							ev.preventDefault();
							load_settings();
						}
					}, _('重新读取'))
				]),
				refs.settings_msg
			])
		]);

		refs.data_from = E('input', { 'type': 'datetime-local' });
		refs.data_to = E('input', { 'type': 'datetime-local' });
		refs.data_cpu = E('input', { 'type': 'checkbox' });
		refs.data_memory = E('input', { 'type': 'checkbox' });
		refs.data_disk = E('input', { 'type': 'checkbox' });
		refs.data_proc = E('input', { 'type': 'checkbox' });
		refs.data_resolution = E('select', {}, [
			E('option', { 'value': 'auto' }, _('自动')),
			E('option', { 'value': 'raw' }, _('原始')),
			E('option', { 'value': '5m' }, _('5 分钟')),
			E('option', { 'value': '1h' }, _('1 小时'))
		]);
		refs.data_limit = E('input', { 'type': 'number', 'min': '1', 'max': '5000', 'value': '2000' });
		refs.data_mounts = E('input', { 'type': 'text', 'placeholder': _('留空表示全部') });
		refs.data_process = E('input', { 'type': 'text', 'placeholder': _('PID / 名称 / 命令行，逗号分隔，最多 8 项') });
		refs.data_msg = E('div', { 'class': 'sd-msg' }, '');
		refs.data_proc_note = E('div', { 'class': 'sd-muted' }, '');
		refs.data_proc_body = E('tbody', {});

		refs.data_cpu_chart = E('div', { 'class': 'sd-chart' });
		refs.data_mem_chart = E('div', { 'class': 'sd-chart' });
		refs.data_disk_chart = E('div', { 'class': 'sd-chart' });
		refs.data_proc_cpu_chart = E('div', { 'class': 'sd-chart' });
		refs.data_proc_mem_chart = E('div', { 'class': 'sd-chart' });
		refs.data_cpu_chart_card = chart_box('sd-data-cpu', _('CPU 使用率（%）'));
		refs.data_mem_chart_card = chart_box('sd-data-mem', _('内存（KB）'));
		refs.data_disk_chart_card = chart_box('sd-data-disk', _('磁盘使用率（%）'));
		refs.data_proc_cpu_chart_card = chart_box('sd-data-proc-cpu', _('进程 CPU（单核 100% 口径）'));
		refs.data_proc_mem_chart_card = chart_box('sd-data-proc-mem', _('进程 RSS（KB）'));
		refs.data_cpu_chart_card.querySelector('.sd-chart').replaceWith(refs.data_cpu_chart);
		refs.data_mem_chart_card.querySelector('.sd-chart').replaceWith(refs.data_mem_chart);
		refs.data_disk_chart_card.querySelector('.sd-chart').replaceWith(refs.data_disk_chart);
		refs.data_proc_cpu_chart_card.querySelector('.sd-chart').replaceWith(refs.data_proc_cpu_chart);
		refs.data_proc_mem_chart_card.querySelector('.sd-chart').replaceWith(refs.data_proc_mem_chart);

		data = E('div', {
			'id': 'sd-pane-data',
			'class': 'sd-pane',
			'role': 'tabpanel',
			'aria-labelledby': 'sd-tab-data'
		}, [
			E('div', { 'class': 'sd-card' }, [
				E('h3', { 'class': 'sd-panel-title' }, _('历史查询')),
				E('div', { 'class': 'sd-toolbar' }, [
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('开始时间')), refs.data_from
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('结束时间')), refs.data_to
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('分辨率')), refs.data_resolution
					]),
					E('div', { 'class': 'sd-field' }, [
						E('label', {}, _('最大点数')), refs.data_limit
					]),
					E('div', { 'class': 'sd-field sd-wide' }, [
						E('label', {}, _('挂载点')), refs.data_mounts
					]),
					E('div', { 'class': 'sd-field sd-wide' }, [
						E('label', {}, _('进程过滤')), refs.data_process
					])
				]),
				E('div', { 'class': 'sd-actions' }, [
					E('label', { 'class': 'sd-check' }, [ refs.data_cpu, _('CPU') ]),
					E('label', { 'class': 'sd-check' }, [ refs.data_memory, _('内存') ]),
					E('label', { 'class': 'sd-check' }, [ refs.data_disk, _('磁盘') ]),
					E('label', { 'class': 'sd-check' }, [ refs.data_proc, _('进程') ]),
					E('button', { 'type': 'button', 'class': 'sd-btn sd-btn-primary', 'click': function(ev) { ev.preventDefault(); run_query(); } }, _('查询')),
					E('button', { 'type': 'button', 'class': 'sd-btn sd-btn-danger', 'click': function(ev) { ev.preventDefault(); clear_history(); } }, _('清空历史'))
				]),
				refs.data_msg
			]),
			refs.data_cpu_chart_card,
			refs.data_mem_chart_card,
			refs.data_disk_chart_card,
			refs.data_proc_cpu_chart_card,
			refs.data_proc_mem_chart_card,
			E('div', { 'class': 'sd-card' }, [
				E('h3', { 'class': 'sd-panel-title' }, _('进程历史摘要')),
				refs.data_proc_note,
				E('div', { 'class': 'sd-table-wrap' }, [
					E('table', { 'class': 'sd-table' }, [
						E('thead', {}, [
							E('tr', {}, [
								E('th', {}, 'PID'),
								E('th', {}, _('名称')),
								E('th', {}, _('命令行')),
								E('th', {}, _('最新 CPU %（单核）')),
								E('th', {}, _('最新 RSS'))
							])
						]),
						refs.data_proc_body
					])
				])
			])
		]);

		root = E('div', { 'class': 'cbi-map sd-app' }, [
			E('link', { 'rel': 'stylesheet', 'href': resource('statedata/uplot.min.css') }),
			style_node(),
			E('h2', {}, _('StateData 运行监控')),
			E('p', { 'class': 'sd-lead' }, _('CPU、内存、磁盘与进程的实时与历史监控。时间为浏览器本地时区。')),
			E('div', { 'class': 'sd-statusbar' }, [
				E('div', { 'class': 'sd-status-main' }, [ refs.status_dot, refs.status_text ]),
				E('div', { 'class': 'sd-status-meta' }, [
					E('span', {}, [ _('最后采样：'), refs.status_last ]),
					E('span', {}, [ _('版本：'), refs.status_version ]),
					E('span', {}, [ _('PID：'), refs.status_pid, ' · ', _('运行：'), refs.status_uptime ]),
					E('span', {}, [ _('数据库：'), refs.status_db, ' · ', refs.status_size, ' · ', _('WAL：'), refs.status_wal ]),
					E('span', {}, [ _('最后错误：'), refs.status_error ]),
					refs.status_counts
				]),
				E('span', { 'class': 'sd-spacer' }),
				E('button', {
					'type': 'button',
					'class': 'sd-btn sd-btn-primary',
					'click': function(ev) {
						ev.preventDefault();
						update_status();
						if (!state.inflight)
							poll_realtime();
					}
				}, _('刷新'))
			]),
			E('div', { 'class': 'sd-tabs', 'role': 'tablist', 'aria-label': _('StateData 页面') }, [
				tab_button('realtime', _('实时')),
				tab_button('settings', _('设置')),
				tab_button('data', _('数据'))
			]),
			realtime,
			settings,
			data
		]);

		state.root = root;
		window.setTimeout(function() {
			activate(root, get_tab());
			if (!state.settingsLoaded)
				load_settings();
			update_status();
			poll_realtime();
		}, 0);

		return root;
	}
});
