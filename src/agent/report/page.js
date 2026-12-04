// Draws a doomscroll run report (kind "run"), the list of runs with the
// side-by-side comparison (kind "index"), or every run on a day-by-day timeline
// with its stats (kind "timeline", plus the runs the scheduler will start in
// the next days) from the JSON embedded in the page.
(() => {
    'use strict';
    const { kind, runs, modes = {}, planned = [], upcomingDays = 7 } = JSON.parse(document.getElementById('data').textContent);
    const root = document.getElementById('app');
    const tooltip = document.getElementById('tooltip');
    // Compare slots: the first three categorical hues (they validate all-pairs in both themes).
    const SLOT_COLORS = ['var(--capture)', 'var(--model)', 'var(--ocr)'];
    const SOURCES = { runner: 'CLI runner', warmup: 'Warm-up', mcp: 'Claude (MCP)' };

    const esc = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const tip = (lines) => esc(lines.filter((line) => line !== undefined && line !== '').join('\n')).replace(/\n/g, '&#10;');
    function fmt(ms) {
        if (ms === undefined || ms === null || !Number.isFinite(ms)) return '–';
        const abs = Math.abs(ms);
        if (abs < 1000) return `${Math.round(ms)} ms`;
        return `${(ms / 1000).toFixed(abs < 10000 ? 2 : 1)} s`;
    }
    function quantile(values, p) {
        if (!values.length) return undefined;
        const sorted = [...values].sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
    }
    const dur = (span) => (span ? span[1] - span[0] : undefined);
    const niceCeil = (ms) => (ms <= 5000 ? Math.ceil(ms / 500) * 500 : Math.ceil(ms / 1000) * 1000);
    const niceStep = (range) => (range <= 2000 ? 250 : range <= 4000 ? 500 : range <= 8000 ? 1000 : range <= 16000 ? 2000 : 5000);
    const judged = (video) => !video.auto;

    function runStart(run) {
        const iso = run.startedAt ?? run.id.slice(0, 24).replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/, 'T$1:$2:$3.$4Z');
        const date = new Date(iso);
        return Number.isNaN(date.getTime()) ? undefined : date;
    }
    function runDate(run) {
        const date = runStart(run);
        return date ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : run.id;
    }
    function duration(ms) {
        if (!ms) return '–';
        const s = Math.round(ms / 1000);
        if (s < 60) return `${s} s`;
        const m = Math.floor(s / 60);
        return m < 60 ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
    }
    const pct = (share) => `${Math.round((share ?? 0) * 100)}%`;
    const REASONS = { completed: 'completed', stopped: 'stopped early', error: 'ended on an error', verification: 'verification screen' };
    const runLabel = (run) => `${runDate(run)} · ${run.app}${run.account ? ` ${run.account}` : ''}`;
    function settingsText(run) {
        const s = run.settings;
        if (!s) return 'settings not recorded';
        return [`settle ${s.settleMs ?? '?'} ms`, s.earlyDecide === undefined ? undefined : `early model call ${s.earlyDecide ? 'on' : 'off'}`]
            .filter(Boolean).join(' · ');
    }
    const hasSpans = (run) => run.videos.some((video) => video.spans);

    const METRICS = [
        { key: 'ttd', label: 'Time to decision', hint: 'Swipe landed → plan ready, for videos the model judged. The headline latency.', get: (v) => (judged(v) && v.spans ? v.spans.decided : undefined) },
        { key: 'settle', label: 'Settle wait', hint: 'Wait before the screenshot (AGENT_SETTLE_MS).', get: (v) => (v.spans ? (dur(v.spans.settle) ?? 0) : undefined) },
        { key: 'screenshot', label: 'Screenshot', hint: 'WDA screenshot round trip.', get: (v) => dur(v.spans?.screenshot) },
        { key: 'images', label: 'Image prep', hint: 'Shrinking the screenshot and cropping the caption for the model.', get: (v) => dur(v.spans?.images) },
        { key: 'ocr', label: 'Caption OCR', hint: 'Reading the caption (code-side ad and same-video checks).', get: (v) => dur(v.spans?.ocr) },
        { key: 'inspect', label: 'App checks', hint: "The app's own checks on the screenshot: ads, cards, reel id.", get: (v) => dur(v.spans?.inspect) },
        { key: 'model', label: 'Model call', hint: 'One OpenRouter call (retry included). Absent for Claude (MCP) runs.', get: (v) => (judged(v) ? v.modelMs : undefined) },
        { key: 'late', label: 'Swipe held by model', hint: 'Skips only: how long after the planned swipe time the plan arrived (0 = the model was not in the way).', get: (v) => (v.watch === 'skip' && judged(v) && v.spans && v.watchMs !== undefined ? Math.max(0, v.spans.decided - v.watchMs) : undefined) },
        { key: 'skipScreen', label: 'Skip: time on screen', hint: 'Skips the model judged: swipe landed → next swipe landed.', get: (v) => (v.watch === 'skip' && judged(v) ? v.screenMs : undefined) },
    ];

    function stats(run, metric) {
        const points = run.videos.flatMap((video) => {
            const value = metric.get(video);
            return value === undefined || value === null || !Number.isFinite(value) ? [] : [{ value, video }];
        });
        const values = points.map((point) => point.value);
        return { points, n: values.length, median: quantile(values, 0.5), p90: quantile(values, 0.9), p95: quantile(values, 0.95), max: values.length ? Math.max(...values) : undefined };
    }

    // ---------- tooltip ----------
    document.addEventListener('mousemove', (event) => {
        const target = event.target instanceof Element ? event.target.closest('[data-tip]') : null;
        if (!target) {
            tooltip.hidden = true;
            return;
        }
        tooltip.textContent = target.getAttribute('data-tip');
        tooltip.hidden = false;
        const pad = 14;
        const box = tooltip.getBoundingClientRect();
        let x = event.clientX + pad;
        let y = event.clientY + pad;
        if (x + box.width > window.innerWidth - 8) x = event.clientX - box.width - pad;
        if (y + box.height > window.innerHeight - 8) y = event.clientY - box.height - pad;
        tooltip.style.left = `${Math.max(8, x)}px`;
        tooltip.style.top = `${Math.max(8, y)}px`;
    });
    document.addEventListener('mouseleave', () => { tooltip.hidden = true; });

    // ---------- shared pieces ----------
    const HATCH = '<pattern id="hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">'
        + '<rect width="5" height="5" style="fill:var(--surface-1)"/><line x1="0" y1="0" x2="0" y2="5" style="stroke:var(--wait-line);stroke-width:1.6"/></pattern>';
    const swatch = (style, extra = '') => `<svg width="14" height="10" aria-hidden="true">${extra}<rect x="0.5" y="0.5" width="13" height="9" rx="2" style="${style}"/></svg>`;

    function tile(label, value, extra) {
        return `<div class="tile"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="extra">${esc(extra ?? '')}</div></div>`;
    }

    // ---------- waterfall ----------
    function waterfall(run) {
        const videos = run.videos.filter((video) => video.spans);
        if (!videos.length) return '';
        const W = 760, L = 92, R = 64, top = 22, rowH = 26, plotW = W - L - R;
        const windowMs = Math.min(15000, Math.max(3000, niceCeil(quantile(videos.map((v) => v.spans.end), 0.75))));
        const x = (ms) => L + (Math.max(0, Math.min(ms, windowMs)) / windowMs) * plotW;
        const height = top + videos.length * rowH + 6;
        const step = niceStep(windowMs);
        let svg = `<svg class="chart" viewBox="0 0 ${W} ${height}" role="img" aria-label="Where each video's time went"><defs>${HATCH}</defs>`;
        for (let t = 0; t <= windowMs; t += step) {
            svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${top - 4}" y2="${height - 4}" style="stroke:var(--grid);stroke-width:1"/>`;
            svg += `<text x="${x(t)}" y="12" text-anchor="middle">${t === 0 ? '0' : fmt(t)}</text>`;
        }
        const seg = (span, y, h, style) => {
            if (!span || span[1] <= span[0]) return '';
            let x1 = x(span[0]);
            let x2 = x(span[1]);
            if (x2 - x1 > 3) { x1 += 1; x2 -= 1; }
            if (x2 - x1 < 1) x2 = x1 + 1;
            return `<rect x="${x1.toFixed(1)}" y="${y}" width="${(x2 - x1).toFixed(1)}" height="${h}" rx="2" style="${style}"/>`;
        };
        videos.forEach((v, i) => {
            const s = v.spans;
            const y0 = top + i * rowH;
            const my = y0 + 4;
            const mh = 10;
            const captureEnd = s.images[1];
            const watchEnd = s.swipe ? s.swipe[0] : s.end;
            let row = '';
            row += seg(s.settle, my, mh, 'fill:url(#hatch)');
            row += seg([s.screenshot[0], captureEnd], my, mh, 'fill:var(--capture)');
            row += seg([captureEnd, s.decided], my, mh, 'fill:url(#hatch)');
            row += seg([s.decided, watchEnd], my, mh, 'fill:var(--watch)');
            for (const extra of [s.follow, s.accountCheck, s.search]) {
                if (extra) row += seg(extra, my, mh, 'fill:none;stroke:var(--text-secondary);stroke-width:1.5');
            }
            row += seg(s.swipe, my, mh, 'fill:var(--swipe)');
            for (const action of s.actions ?? []) {
                const ax = x(action.at[0]);
                row += `<line x1="${ax}" x2="${ax}" y1="${my - 2}" y2="${my + mh + 2}" style="stroke:var(--text-primary);stroke-width:2"/>`;
            }
            row += seg(s.model, y0 + 16, 3, 'fill:var(--model)');
            row += seg([s.screenshot[1], Math.max(s.ocr[1], s.inspect[1])], y0 + 20, 3, 'fill:var(--ocr)');
            const plan = v.auto ? `auto: ${v.auto}` : (v.watch ?? '');
            row += `<text x="${L - 8}" y="${y0 + 13}" text-anchor="end"><tspan class="strong">#${v.video}</tspan> ${esc(plan.length > 10 ? plan.slice(0, 10) : plan)}</text>`;
            row += `<text x="${W - R + 6}" y="${y0 + 13}">${s.end > windowMs ? '→ ' : ''}${fmt(s.end)}</text>`;
            const lines = [
                `#${v.video} · ${v.auto ? `auto-skip: ${v.auto}` : `${v.watch} · on-niche ${v.onNiche ?? '?'}`}${v.place === 'search' ? ' · search' : ''}`,
                v.caption ? v.caption.slice(0, 90) : undefined,
                ' ',
                `Time to decision   ${fmt(s.decided)}`,
                s.settle ? `Settle wait   ${fmt(dur(s.settle))}` : undefined,
                `Screenshot   ${fmt(dur(s.screenshot))}`,
                `Image prep   ${fmt(dur(s.images))}`,
                `Caption OCR   ${fmt(dur(s.ocr))}`,
                `App checks   ${fmt(dur(s.inspect))}`,
                s.model ? `Model call   ${fmt(dur(s.model))}  (${fmt(s.model[0])} → ${fmt(s.model[1])})${v.provider ? ` · ${v.provider}` : ''}` : undefined,
                v.watchMs !== undefined ? `Planned on screen   ${fmt(v.watchMs)}` : undefined,
                (s.actions ?? []).length ? `Actions   ${s.actions.map((a) => `${a.kind} at ${fmt(a.at[0])}`).join(', ')}` : undefined,
                s.follow ? `Follow   ${fmt(dur(s.follow))}` : undefined,
                s.accountCheck ? `Account check   ${fmt(dur(s.accountCheck))}` : undefined,
                s.search ? `Search detour   ${fmt(dur(s.search))}` : undefined,
                s.swipe ? `Swipe   ${fmt(dur(s.swipe))}` : undefined,
                `On screen   ${fmt(s.end)}`,
                v.retries ? `After ${v.retries} retried swipe(s)` : undefined,
            ];
            row += `<rect x="0" y="${y0}" width="${W}" height="${rowH}" style="fill:transparent" data-tip="${tip(lines)}"/>`;
            svg += row;
        });
        svg += '</svg>';
        const legend = `<div class="legend">
            <span>${swatch('fill:url(#hatch-legend)', `<defs>${HATCH.replace('id="hatch"', 'id="hatch-legend"')}</defs>`)}Waiting (settle, OCR, model)</span>
            <span>${swatch('fill:var(--capture)')}Capture (screenshot + image prep)</span>
            <span>${swatch('fill:var(--watch)')}Watching</span>
            <span>${swatch('fill:var(--swipe)')}Swipe</span>
            <span>${swatch('fill:none;stroke:var(--text-secondary);stroke-width:1.5')}Follow / account check / search</span>
            <span><svg width="14" height="10" aria-hidden="true"><line x1="7" x2="7" y1="0" y2="10" style="stroke:var(--text-primary);stroke-width:2"/></svg>Like / save / comment</span>
            <span><svg width="14" height="10" aria-hidden="true"><rect y="3" width="14" height="3" rx="1" style="fill:var(--model)"/></svg>Model call</span>
            <span><svg width="14" height="10" aria-hidden="true"><rect y="3" width="14" height="3" rx="1" style="fill:var(--ocr)"/></svg>Caption OCR + app checks</span>
        </div>`;
        return `<section class="card"><h2>Where each video's time went</h2>
            <p class="hint">One row per video, from the swipe landing (0) to the next swipe landing. The thin lines under each bar run alongside it.
            Rows past ${fmt(windowMs)} are cut (→). Hover a row for every step.</p>${legend}<div class="scroll">${svg}</div></section>`;
    }

    // ---------- distributions ----------
    function strips(list, colors) {
        const metrics = METRICS.filter((metric) => list.some((run) => stats(run, metric).n));
        if (!metrics.length) return '';
        const W = 760, L = 150, R = 150, plotW = W - L - R, sub = 20, pad = 10, top = 6;
        const rowH = list.length * sub + pad * 2;
        const p95s = metrics.flatMap((metric) => list.map((run) => stats(run, metric).p95 ?? 0));
        const xmax = Math.max(500, niceCeil(Math.max(...p95s) * 1.05));
        const x = (ms) => L + (Math.min(Math.max(ms, 0), xmax) / xmax) * plotW;
        const height = top + metrics.length * rowH + 22;
        let svg = `<svg class="chart" viewBox="0 0 ${W} ${height}" role="img" aria-label="Step time distributions">`;
        const step = niceStep(xmax);
        for (let t = 0; t <= xmax; t += step) {
            svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${height - 20}" style="stroke:var(--grid);stroke-width:1"/>`;
            svg += `<text x="${x(t)}" y="${height - 6}" text-anchor="middle">${t === 0 ? '0' : fmt(t)}</text>`;
        }
        metrics.forEach((metric, m) => {
            const y0 = top + m * rowH;
            if (m > 0) svg += `<line x1="0" x2="${W}" y1="${y0}" y2="${y0}" style="stroke:var(--border);stroke-width:1"/>`;
            svg += `<text x="0" y="${y0 + rowH / 2 + 4}" class="strong" data-tip="${tip([metric.label, metric.hint])}">${esc(metric.label)}</text>`;
            list.forEach((run, r) => {
                const st = stats(run, metric);
                const cy = y0 + pad + r * sub + sub / 2;
                const color = colors[r];
                st.points.forEach((point, i) => {
                    const jitter = (((i * 7919) % 9) - 4) * 1.1;
                    const clipped = point.value > xmax;
                    svg += `<circle cx="${x(point.value).toFixed(1)}" cy="${(cy + jitter).toFixed(1)}" r="4" style="fill:${clipped ? 'var(--surface-1)' : color};fill-opacity:${clipped ? 1 : 0.55};stroke:${clipped ? color : 'var(--surface-1)'};stroke-width:${clipped ? 2 : 1}" data-tip="${tip([
                        `${metric.label}: ${fmt(point.value)}${clipped ? ' (off the axis)' : ''}`,
                        `#${point.video.video} · ${point.video.auto ? `auto: ${point.video.auto}` : point.video.watch}`,
                        list.length > 1 ? runLabel(run) : undefined,
                    ])}"/>`;
                });
                if (st.median !== undefined) {
                    const mx = x(st.median);
                    svg += `<line x1="${mx}" x2="${mx}" y1="${cy - 8}" y2="${cy + 8}" style="stroke:var(--text-primary);stroke-width:2"/>`;
                }
                svg += `<text x="${W - R + 10}" y="${cy + 4}">${st.n ? `<tspan class="strong">${fmt(st.median)}</tspan> · p90 ${fmt(st.p90)}` : 'not recorded'}</text>`;
            });
        });
        svg += '</svg>';
        const legend = list.length > 1
            ? `<div class="legend">${list.map((run, r) => `<span>${swatch(`fill:${colors[r]}`)}${esc(runLabel(run))} · ${esc(settingsText(run))}</span>`).join('')}
               <span><svg width="14" height="14" aria-hidden="true"><line x1="7" x2="7" y1="0" y2="14" style="stroke:var(--text-primary);stroke-width:2"/></svg>Median</span></div>`
            : '<div class="legend"><span><svg width="14" height="14" aria-hidden="true"><line x1="7" x2="7" y1="0" y2="14" style="stroke:var(--text-primary);stroke-width:2"/></svg>Median</span><span>Hollow dot: past the axis</span></div>';
        return `<section class="card"><h2>Step times</h2><p class="hint">One dot per video; numbers on the right are median · p90. Hover a step name for what it measures.</p>${legend}<div class="scroll">${svg}</div></section>`;
    }

    // ---------- run page ----------
    function kpis(run) {
        const ttd = stats(run, METRICS[0]);
        const model = stats(run, METRICS.find((m) => m.key === 'model'));
        const skip = stats(run, METRICS.find((m) => m.key === 'skipScreen'));
        const late = stats(run, METRICS.find((m) => m.key === 'late'));
        const held = late.points.filter((p) => p.value > 0).length;
        return `<div class="tiles">
            ${tile('Time to decision (median)', ttd.n ? fmt(ttd.median) : '–', ttd.n ? `p90 ${fmt(ttd.p90)} · ${ttd.n} videos` : 'not recorded in this run')}
            ${tile('Model call (median)', model.n ? fmt(model.median) : '–', model.n ? `p90 ${fmt(model.p90)}` : run.source === 'mcp' ? 'Claude decides (MCP)' : 'not recorded')}
            ${tile('Skip: time on screen (median)', skip.n ? fmt(skip.median) : '–', skip.n ? `p90 ${fmt(skip.p90)} · ${skip.n} skips` : 'no judged skips')}
            ${tile('Skips held by the model', late.n ? `${held} of ${late.n}` : '–', late.n ? `median hold ${fmt(late.median)} · p90 ${fmt(late.p90)}` : 'not recorded in this run')}
        </div>`;
    }

    // Dataset rows keep only the full frame: the table shows it scaled down, and
    // the caption area the model got as a CSS crop of the same file.
    const THUMB_WIDTH = 54;
    const CROP_WIDTH = 150;
    function frameCell(v) {
        if (!v.frame) return '<td></td>';
        const src = encodeURI(v.frame.file);
        const thumbHeight = Math.round(THUMB_WIDTH * v.frame.height / v.frame.width);
        const thumb = `<a href="${esc(src)}" target="_blank"><img class="thumb" src="${esc(src)}" width="${THUMB_WIDTH}" height="${thumbHeight}" loading="lazy" alt="Frame of video ${v.video}"></a>`;
        const r = v.captionRect;
        if (!r || !r.width || !r.height) return `<td>${thumb}</td>`;
        const k = CROP_WIDTH / r.width;
        const crop = `<div class="crop" role="img" aria-label="Caption area of video ${v.video}" style="width:${CROP_WIDTH}px;height:${Math.round(r.height * k)}px;`
            + `background-image:url('${esc(src)}');background-size:${(v.frame.width * k).toFixed(1)}px ${(v.frame.height * k).toFixed(1)}px;`
            + `background-position:${(-r.x * k).toFixed(1)}px ${(-r.y * k).toFixed(1)}px"></div>`;
        return `<td><div class="frame">${thumb}${crop}</div></td>`;
    }

    function videoTable(run) {
        const frames = run.videos.some((v) => v.frame);
        const rows = run.videos.map((v) => {
            const s = v.spans;
            const plan = v.auto ? `auto: ${v.auto}` : `${v.watch ?? ''} ${v.onNiche ?? ''}`;
            const acts = [v.liked && 'like', v.saved && 'save', v.commented && 'comment', v.followed && 'follow'].filter(Boolean).join(' ');
            const said = v.comment ? `<div class="said">${icon('comment')}“${esc(v.comment.text)}”${v.comment.error ? ' (failed)' : v.comment.verified === false ? ' (not confirmed)' : ''}</div>` : '';
            return `<tr><td class="num">${v.video}</td>${frames ? frameCell(v) : ''}<td>${esc(plan)}${acts ? ` · ${acts}` : ''}${said}</td>
                <td class="num">${fmt(s?.decided)}</td><td class="num">${fmt(dur(s?.screenshot))}</td><td class="num">${fmt(dur(s?.ocr))}</td>
                <td class="num">${fmt(v.modelMs)}</td><td class="num">${fmt(v.screenMs)}</td><td>${esc(v.provider ?? '')}</td><td class="caption">${esc(v.caption)}</td></tr>`;
        }).join('');
        return `<section class="card"><details><summary>All videos (${run.videos.length})</summary><div class="scroll"><table>
            <thead><tr><th class="num">#</th>${frames ? '<th>Frame · caption crop</th>' : ''}<th>Plan</th><th class="num">Time to decision</th><th class="num">Screenshot</th><th class="num">OCR</th><th class="num">Model</th><th class="num">On screen</th><th>Provider</th><th>Caption</th></tr></thead>
            <tbody>${rows}</tbody></table></div></details></section>`;
    }

    // ---------- icons (24×24 line icons, drawn in currentColor) ----------
    const ICON_PATHS = {
        play: '<polygon points="6 3 20 12 6 21 6 3"/>',
        ad: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
        skip: '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/>',
        heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
        save: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
        comment: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
        follow: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" x2="19" y1="8" y2="14"/><line x1="22" x2="16" y1="11" y2="11"/>',
        target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
        search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
        phone: '<rect width="14" height="20" x="5" y="2" rx="2"/><path d="M12 18h.01"/>',
        clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
        check: '<path d="M20 6 9 17l-5-5"/>',
        cross: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
        calendar: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/>',
        stop: '<rect x="6" y="6" width="12" height="12" rx="1"/>',
        warn: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    };
    const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name]}</svg>`;

    /** How the run ended: an icon, a word and a colour (never the colour alone). */
    function statusBadge(run) {
        const [cls, name, label] = run.reason === 'completed' ? ['good', 'check', 'Completed']
            : run.reason === 'error' ? ['bad', 'cross', 'Error']
                : run.reason === 'verification' ? ['bad', 'warn', 'Verification']
                    : run.reason === 'stopped' ? ['warn', 'stop', 'Stopped early']
                        : ['warn', 'warn', run.statsFromDecisions ? 'No summary' : (run.reason ?? 'Unknown')];
        return `<span class="badge ${cls}">${icon(name)}${esc(label)}</span>`;
    }
    const appBadge = (app) => `<span class="app-badge" style="--app:${appColor(app)}">${esc(app)}</span>`;

    // ---------- run stats ----------
    // Engagement gets its own colour; the feed counts stay grey.
    const STAT_ITEMS = [
        ['videos', 'videos', 'play', 'neutral', 'Videos the model judged (ads not included)'],
        ['ads', 'ads', 'ad', 'neutral', 'Ads skipped by code'],
        ['skips', 'skips', 'skip', 'neutral', 'Judged videos skipped quickly'],
        ['likes', 'likes', 'heart', 'like'],
        ['comments', 'comments', 'comment', 'comment'],
        ['follows', 'follows', 'follow', 'follow'],
        ['saves', 'saves', 'save', 'save'],
    ];
    function statChips(run) {
        const st = run.stats;
        if (!st) return '<p class="hint">No stats recorded.</p>';
        const items = STAT_ITEMS.map(([key, label, iconName, tone, hint]) => `<span class="chip ${tone}${st[key] ? '' : ' zero'}"${hint ? ` data-tip="${tip([hint])}"` : ''}>${icon(iconName)}<b>${st[key]}</b> ${esc(label)}</span>`);
        const share = Math.max(0, Math.min(1, st.onNicheShare ?? 0));
        items.push(`<span class="chip niche" data-tip="${tip([`${st.onNiche} of ${st.videos} judged videos on-niche (or on-persona in warm-up 1)`])}">${icon('target')}<b>${pct(share)}</b> on-niche<span class="meter"><span style="width:${Math.round(share * 100)}%"></span></span></span>`);
        if (st.search) items.push(`<span class="chip neutral" data-tip="${tip([`Search "${st.search.query}"`, st.search.error])}">${icon('search')}<b>${st.search.videos}</b> search videos${st.search.error ? ' ⚠' : ''}</span>`);
        return `<div class="chips">${items.join('')}</div>`;
    }
    function statsCard(run) {
        const start = runStart(run);
        const time = start ? start.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : undefined;
        const extra = [time, modes[run.mode] ?? run.mode, run.personality].filter(Boolean).join(' · ');
        return `<section class="card"><h2>Run report</h2>
            <div class="run-head">${appBadge(run.app)}<span class="meta">${icon('phone')}${esc(run.device ?? (run.udid ? `device ${run.udid.slice(-6)}` : 'device not recorded'))}</span>
            <span class="meta">${icon('clock')}${esc(duration(run.elapsedMs))}</span><span>${esc(extra)}</span>${statusBadge(run)}</div>${statChips(run)}
            ${run.statsFromDecisions ? '<p class="hint" style="margin:8px 0 0">Counted from the decisions log: this run never wrote a summary.</p>' : ''}</section>`;
    }

    /** Every comment the run tried to leave, with its text and how it went. */
    function commentsCard(run) {
        const tried = run.videos.filter((v) => v.comment);
        if (!tried.length) return '';
        const rows = tried.map((v) => {
            const c = v.comment;
            const [cls, name, label] = c.error ? ['bad', 'cross', 'Failed'] : c.verified === false ? ['warn', 'warn', 'Not confirmed'] : ['good', 'check', 'Posted'];
            return `<tr><td class="num">${v.video}</td><td class="comment-text">“${esc(c.text)}”</td>
                <td><span class="badge ${cls}"${c.error ? ` data-tip="${tip([c.error])}"` : ''}>${icon(name)}${esc(label)}</span>${c.error ? `<div class="hint" style="margin:4px 0 0">${esc(c.error)}</div>` : ''}</td>
                <td class="caption">${esc(v.caption)}</td></tr>`;
        }).join('');
        return `<section class="card"><h2>Comments (${tried.length})</h2><div class="scroll"><table>
            <thead><tr><th class="num">Video</th><th>Comment</th><th>Result</th><th>Video caption</th></tr></thead>
            <tbody>${rows}</tbody></table></div></section>`;
    }

    /** Every screenshot the run took, grouped by the video the session was on, each with the code that asked for it. */
    const CAPTURE_WIDTH = 90;
    function capturesCard(run) {
        const all = run.captures ?? [];
        if (!all.length) return '';
        const start = all[0] ? Date.parse(all[0].at) : 0;
        const groups = new Map();
        for (const c of all) {
            const key = c.beforeStart ? 'before' : String(c.afterVideo ?? 0);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(c);
        }
        const title = (key) => key === 'before' ? 'Before the run folder (unlock, opening the app)' : key === '0' ? 'Before the first video' : `Video ${key}, until the next one`;
        const cell = (c) => {
            const src = encodeURI(c.file);
            const time = new Date(c.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            const lines = [`#${c.n} · ${time} · +${((Date.parse(c.at) - start) / 1000).toFixed(1)} s · ${c.kind}${c.sameAs ? ` · same image as #${c.sameAs}` : ''}`, ...c.where];
            return `<figure class="capture"><a href="${esc(src)}" target="_blank"><img class="thumb" src="${esc(src)}" width="${CAPTURE_WIDTH}" loading="lazy" alt="Screenshot ${c.n}" data-tip="${tip(lines)}"></a>
                <figcaption>#${c.n} ${esc(time)}<br><span class="hint">${esc((c.where[0] ?? '').replace(/^.*\//, ''))}</span></figcaption></figure>`;
        };
        const sections = [...groups.entries()].map(([key, items]) =>
            `<details><summary>${esc(title(key))} <span class="hint">(${items.length})</span></summary><div class="captures">${items.map(cell).join('')}</div></details>`).join('');
        return `<section class="card"><h2>Every screenshot (${all.length})</h2><p class="hint">Each capture the run took, for a decision, an OCR read, a check or a tap. Hover one for the code that asked for it; click to open it full size.</p>${sections}</section>`;
    }

    function runPage(run) {
        const meta = [
            runDate(run), SOURCES[run.source] ?? 'started by: not recorded', run.personality, run.model, settingsText(run),
            `${run.videos.length} videos`, run.elapsedMs ? (run.elapsedMs < 60000 ? `${Math.round(run.elapsedMs / 1000)} s` : `${Math.round(run.elapsedMs / 60000)} min`) : undefined, run.reason,
        ].filter(Boolean).join(' · ');
        const older = hasSpans(run) ? '' : '<p class="hint">This run was recorded before step timings existed: only the model call and time on screen are known.</p>';
        root.innerHTML = `<p class="hint"><a href="../index.html">← All runs</a> · <a href="../timeline.html#run-${encodeURIComponent(run.id)}">Timeline</a></p>
            <h1>${esc(run.app)}${run.account ? ` · ${esc(run.account)}` : ''}</h1><p class="sub">${esc(meta)}</p>${statsCard(run)}${commentsCard(run)}${capturesCard(run)}${older}
            ${kpis(run)}${waterfall(run)}${strips([run], [SLOT_COLORS[0]])}${videoTable(run)}`;
    }

    // ---------- index page ----------
    function indexPage() {
        const slots = new Map();
        const pickDefault = runs.filter((run) => hasSpans(run)).slice(0, 2);
        (pickDefault.length ? pickDefault : runs.filter((run) => run.videos.length).slice(0, 1)).forEach((run, i) => slots.set(run.id, i));
        const filters = { app: '', source: '' };
        const apps = [...new Set(runs.map((run) => run.app))].sort();
        // 'none' = runs recorded before the source was (the filter's '' means all).
        const sourceOf = (run) => run.source ?? 'none';
        const sources = [...new Set(runs.map(sourceOf))].sort();

        function compareTable(list) {
            const metrics = METRICS.filter((metric) => list.some((run) => stats(run, metric).n));
            const head = list.map((run) => `<th class="num"><span class="swatch" style="background:${SLOT_COLORS[slots.get(run.id)]}"></span>${esc(runLabel(run))}<br><span style="font-weight:400">${esc(settingsText(run))}</span></th>`).join('');
            const body = metrics.map((metric) => {
                const base = stats(list[0], metric).median;
                const cells = list.map((run, r) => {
                    const st = stats(run, metric);
                    if (!st.n) return '<td class="num">–</td>';
                    let delta = '';
                    if (r > 0 && base !== undefined) {
                        const d = st.median - base;
                        const sign = d > 0 ? '+' : d < 0 ? '−' : '±';
                        const share = base ? ` (${d ? sign : ''}${Math.round(Math.abs(d / base) * 100)}%)` : '';
                        delta = `<br><span style="color:var(--text-secondary)">${sign}${fmt(Math.abs(d))}${share} vs first</span>`;
                    }
                    return `<td class="num">${fmt(st.median)} <span style="color:var(--text-secondary)">· p90 ${fmt(st.p90)}</span>${delta}</td>`;
                }).join('');
                return `<tr><td data-tip="${tip([metric.label, metric.hint])}">${esc(metric.label)}</td>${cells}</tr>`;
            }).join('');
            return `<div class="scroll"><table><thead><tr><th>Median</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
        }

        function render() {
            // Oldest first, so the deltas read "after vs before".
            const selected = runs.filter((run) => slots.has(run.id)).sort((a, b) => a.id.localeCompare(b.id));
            const visible = runs.filter((run) => (!filters.app || run.app === filters.app) && (!filters.source || sourceOf(run) === filters.source));
            const full = slots.size >= 3;
            const ttdMetric = METRICS[0];
            const skipMetric = METRICS.find((m) => m.key === 'skipScreen');
            const modelMetric = METRICS.find((m) => m.key === 'model');
            const rows = visible.map((run) => {
                const on = slots.has(run.id);
                return `<tr${run.videos.length ? '' : ' class="off"'}>
                    <td><input type="checkbox" data-run="${esc(run.id)}" ${on ? 'checked' : ''} ${!on && full ? 'disabled' : ''} aria-label="Compare ${esc(runLabel(run))}">
                        ${on ? `<span class="swatch" style="background:${SLOT_COLORS[slots.get(run.id)]}"></span>` : ''}</td>
                    <td><a href="${encodeURI(run.id)}/report.html" data-tip="Open this run's report">${esc(runDate(run))}</a></td><td>${esc(run.app)}</td><td>${esc(run.account ?? '')}</td><td>${esc(SOURCES[run.source] ?? '–')}</td>
                    <td class="num">${run.videos.length}</td><td>${esc(run.settings ? settingsText(run) : '–')}</td>
                    <td class="num">${fmt(stats(run, ttdMetric).median)}</td><td class="num">${fmt(stats(run, skipMetric).median)}</td><td class="num">${fmt(stats(run, modelMetric).median)}</td></tr>`;
            }).join('');
            const select = (name, values, label) => `<label>${label} <select data-filter="${name}"><option value="">All</option>${values.map((value) => `<option value="${esc(value)}" ${filters[name] === value ? 'selected' : ''}>${esc(name === 'source' ? (SOURCES[value] ?? 'not recorded') : value)}</option>`).join('')}</select></label>`;
            root.innerHTML = `<h1>Doomscroll runs</h1><p class="sub">${runs.length} runs in .agent-runs · tick up to three to compare them · <a href="timeline.html">Timeline with run stats →</a></p>
                <section class="card"><div class="filters">${select('app', apps, 'App')}${select('source', sources, 'Started by')}</div>
                <div class="scroll"><table><thead><tr><th></th><th>Started</th><th>App</th><th>Account</th><th>Started by</th><th class="num">Videos</th><th>Latency settings</th>
                <th class="num">Time to decision</th><th class="num">Skip on screen</th><th class="num">Model call</th></tr></thead><tbody>${rows}</tbody></table></div>
                <p class="hint" style="margin-top:8px">Medians. Time to decision is only known for runs with step timings.</p></section>
                ${selected.length ? `<section class="card"><h2>Comparison</h2><p class="hint">Oldest run first; deltas are against it.</p>${compareTable(selected)}</section>${strips(selected, selected.map((run) => SLOT_COLORS[slots.get(run.id)]))}` : ''}`;
        }

        root.addEventListener('change', (event) => {
            const target = event.target;
            if (target.matches('input[data-run]')) {
                const id = target.getAttribute('data-run');
                if (target.checked) {
                    const used = new Set(slots.values());
                    const free = [0, 1, 2].find((slot) => !used.has(slot));
                    if (free !== undefined) slots.set(id, free);
                } else {
                    slots.delete(id);
                }
                render();
            } else if (target.matches('select[data-filter]')) {
                filters[target.getAttribute('data-filter')] = target.value;
                render();
            }
        });
        render();
    }

    // ---------- timeline page ----------
    // Apps keep a fixed hue (the validated categorical order), whatever the filter.
    const APP_COLORS = { tiktok: 'var(--capture)', facebook: 'var(--model)', instagram: 'var(--ocr)' };
    const appColor = (app) => APP_COLORS[app] ?? 'var(--swipe)';
    const deviceOf = (run) => run.device ?? (run.udid ? `device ${run.udid.slice(-6)}` : 'unknown device');
    const clock = (date) => date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    const dayKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

    const UPCOMING_DAYS = upcomingDays;
    function timelinePage() {
        const filters = { device: '', app: '', account: '' };
        const all = runs.map((run) => {
            const start = runStart(run);
            return { run, start, end: new Date(start.getTime() + (run.elapsedMs ?? 0)) };
        }).sort((a, b) => b.start - a.start);
        // Upcoming runs share the shape ({ run, start, end }), so the filters and the day tracks take both.
        const now = Date.now();
        const upcoming = planned.map((run) => {
            const start = new Date(run.startedAt);
            return { run, start, end: new Date(start.getTime() + (run.estimatedMs ?? 0)), planned: true };
        }).filter(({ start }) => !Number.isNaN(start.getTime())).sort((a, b) => a.start - b.start);
        const values = (get) => [...new Set([...all, ...upcoming].map(({ run }) => get(run)).filter(Boolean))].sort();
        const options = { device: values(deviceOf), app: values((run) => run.app), account: values((run) => run.account) };
        const keep = ({ run }) => (!filters.device || deviceOf(run) === filters.device) && (!filters.app || run.app === filters.app)
            && (!filters.account || run.account === filters.account);

        function totals(list, next) {
            const sum = (key) => list.reduce((total, { run }) => total + (run.stats?.[key] ?? 0), 0);
            const ms = list.reduce((total, { run }) => total + (run.elapsedMs ?? 0), 0);
            const days = new Set(list.map(({ start }) => dayKey(start))).size;
            const ok = list.filter(({ run }) => run.reason === 'completed').length;
            const iconTile = (name, tone, label, value, extra) => `<div class="tile"><div class="label"><span class="chip-icon ${tone}">${icon(name)}</span>${esc(label)}</div><div class="value">${esc(value)}</div><div class="extra">${esc(extra)}</div></div>`;
            return `<div class="tiles">
                ${iconTile('check', 'good', 'Runs', String(list.length), `${ok} completed · ${days} day${days === 1 ? '' : 's'}`)}
                ${iconTile('clock', 'neutral', 'Time scrolling', duration(ms), list.length ? `${duration(ms / list.length)} per run` : '')}
                ${iconTile('play', 'neutral', 'Videos', String(sum('videos')), `${sum('ads')} ads · ${sum('skips')} skips`)}
                ${iconTile('heart', 'like', 'Likes', String(sum('likes')), `${sum('comments')} comments · ${sum('follows')} follows · ${sum('saves')} saves`)}
                ${planned.length ? iconTile('calendar', 'neutral', 'Scheduled', String(next.length), next.length ? `next ${next[0].start.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })} · ${UPCOMING_DAYS} days` : `none in the next ${UPCOMING_DAYS} days`) : ''}
            </div>`;
        }

        // One day: a lane per phone, each run a bar from its start to its end.
        // Upcoming runs: a dashed outline, and past their next fire time a faint band for the ±1 h they may move.
        const jitterMs = ({ run }) => (run.jitterMinutes ?? 0) * 60000;
        function dayTrack(list) {
            const lanes = [...new Set(list.map(({ run }) => deviceOf(run)))].sort();
            // Always the whole day, midnight to midnight (a run past midnight is cut at the edge).
            const hour = 3600000;
            const base = new Date(list[0].start); base.setHours(0, 0, 0, 0);
            const from = base.getTime();
            const next = new Date(base); next.setDate(next.getDate() + 1);
            const to = next.getTime();
            const span = to - from;
            const W = 1000, LABEL = 150, LANE = 30, TOP = 22;
            const x = (t) => LABEL + ((Math.min(to, Math.max(from, t)) - from) / span) * (W - LABEL - 8);
            const H = TOP + lanes.length * LANE + 4;
            // A grid line every hour, a label every 2 hours.
            let ticks = '';
            for (let h = 0; from + h * hour <= to; h += 1) {
                const t = from + h * hour;
                ticks += `<line x1="${x(t)}" x2="${x(t)}" y1="${TOP - 4}" y2="${H}" style="stroke:var(--grid)${h % 2 ? ';opacity:0.5' : ''}"/>`;
                if (h % 2 === 0) ticks += `<text x="${x(t)}" y="12" text-anchor="${t >= to ? 'end' : 'middle'}">${esc(new Date(t).toLocaleTimeString(undefined, { hour: 'numeric' }))}</text>`;
            }
            const rows = lanes.map((lane, i) => {
                const y = TOP + i * LANE;
                const bars = list.filter(({ run }) => deviceOf(run) === lane).map((item) => {
                    const { run, start, end } = item;
                    const x0 = x(start.getTime());
                    const w = Math.max(6, x(end.getTime()) - x0);
                    if (item.planned) {
                        const j = jitterMs(item);
                        const band = j ? `<rect x="${x(start.getTime() - j)}" y="${y + 9}" width="${x(end.getTime() + j) - x(start.getTime() - j)}" height="${LANE - 18}" rx="3" style="fill:${appColor(run.app)};opacity:0.14"/>` : '';
                        return `${band}<a href="#plan-${encodeURIComponent(run.id)}"><rect x="${x0}" y="${y + 3}" width="${w}" height="${LANE - 6}" rx="4" style="fill:color-mix(in srgb, ${appColor(run.app)} 28%, var(--surface-1));stroke:${appColor(run.app)};stroke-width:1.5;stroke-dasharray:4 3" data-tip="${tip(planTip(item, lane))}"/></a>`;
                    }
                    const st = run.stats ?? {};
                    const lines = [
                        `${clock(start)}–${clock(end)} · ${duration(run.elapsedMs)}`, `${run.app}${run.account ? ` ${run.account}` : ''} · ${lane}`,
                        modes[run.mode] ?? run.mode,
                        `${st.videos ?? 0} videos · ${st.ads ?? 0} ads · ${st.skips ?? 0} skips`,
                        `${st.likes ?? 0} likes · ${st.saves ?? 0} saves · ${st.comments ?? 0} comments · ${st.follows ?? 0} follows`,
                        `${pct(st.onNicheShare)} on-niche`, REASONS[run.reason] ?? run.reason, 'Click for the run report',
                    ];
                    return `<a href="#run-${encodeURIComponent(run.id)}"><rect x="${x0}" y="${y + 3}" width="${w}" height="${LANE - 6}" rx="4" style="fill:${appColor(run.app)};stroke:var(--surface-1);stroke-width:2" data-tip="${tip(lines)}"/></a>`;
                }).join('');
                return `<text x="0" y="${y + LANE / 2 + 4}" class="strong">${esc(lane.length > 22 ? `${lane.slice(0, 21)}…` : lane)}</text>${bars}`;
            }).join('');
            const nowLine = now > from && now < to
                ? `<line x1="${x(now)}" x2="${x(now)}" y1="${TOP - 4}" y2="${H}" style="stroke:var(--bad);stroke-width:1.5"/><text x="${x(now)}" y="${H - 1}" text-anchor="middle" style="fill:var(--bad);font-size:9px" dy="-1">now</text>` : '';
            return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Runs by phone over the whole day">${ticks}${rows}${nowLine}</svg>`;
        }

        function planWhen({ run, start }) {
            return run.approximate ? `≈ ${clock(start)} ±${Math.round(run.jitterMinutes / 60) || 1} h` : clock(start);
        }
        function planExtra({ run }) {
            return [
                run.kind === 'warmup' ? `Warm-up${run.steps ? ` ${run.step}/${run.steps}` : ''}` : 'Doomscroll',
                run.personality, run.skipChance ? `${Math.round(run.skipChance * 100)}% skip chance` : '',
            ].filter(Boolean).join(' · ');
        }
        function planTip(item, lane) {
            const { run } = item;
            return [
                `Scheduled · ${planWhen(item)} · ${run.minutes}`, `${run.app}${run.account ? ` ${run.account}` : ''} · ${lane}`, planExtra(item),
                run.approximate ? 'Recurring: fires up to 1 h either side of this slot' : 'Next fire time (exact)',
            ];
        }
        function planCard(item) {
            const { run } = item;
            return `<article class="run plan" id="plan-${esc(run.id)}" style="--app:${appColor(run.app)}">
                <div class="run-head"><span class="when">${esc(planWhen(item))}</span>${appBadge(run.app)}
                ${run.account ? `<span class="account">${esc(run.account)}</span>` : ''}
                <span class="meta">${icon('phone')}${esc(deviceOf(run))}</span><span class="meta">${icon('clock')}${esc(run.minutes)}</span>
                <span>${esc(planExtra(item))}</span><span class="badge neutral">${icon('calendar')}Scheduled</span></div></article>`;
        }

        function runCard({ run, start, end }) {
            const extra = [modes[run.mode] ?? run.mode, SOURCES[run.source]].filter(Boolean).join(' · ');
            return `<article class="run" id="run-${esc(run.id)}" style="--app:${appColor(run.app)}">
                <div class="run-head"><span class="when">${esc(clock(start))}–${esc(clock(end))}</span>${appBadge(run.app)}
                ${run.account ? `<span class="account">${esc(run.account)}</span>` : ''}
                <span class="meta">${icon('phone')}${esc(deviceOf(run))}</span><span class="meta">${icon('clock')}${esc(duration(run.elapsedMs))}</span>
                ${extra ? `<span>${esc(extra)}</span>` : ''}${statusBadge(run)}
                <a href="${encodeURI(run.id)}/report.html">Details →</a></div>${statChips(run)}</article>`;
        }

        function upcomingDays(next) {
            const byDay = new Map();
            for (const item of next) {
                const key = dayKey(item.start);
                if (!byDay.has(key)) byDay.set(key, []);
                byDay.get(key).push(item);
            }
            const sections = [...byDay.values()].map((items, index) => {
                const label = items[0].start.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
                return `<section class="card day upcoming"><h2>${icon('calendar')} ${esc(label)}</h2><p class="hint">${items.length} scheduled run${items.length === 1 ? '' : 's'} · about ${duration(items.reduce((t, { run }) => t + (run.estimatedMs ?? 0), 0))}</p>
                    ${dayTrack(items)}<details${index === 0 ? ' open' : ''}><summary class="hint">The ${items.length} run${items.length === 1 ? '' : 's'}</summary><div class="runs">${items.map(planCard).join('')}</div></details></section>`;
            });
            // Today and tomorrow up front; the later days folded, so the past runs stay in reach.
            const later = sections.slice(2);
            return sections.slice(0, 2).join('') + (later.length
                ? `<details class="later"><summary class="hint">${later.length} more day${later.length === 1 ? '' : 's'} scheduled</summary>${later.join('')}</details>` : '');
        }

        function render() {
            const list = all.filter(keep);
            const next = upcoming.filter(keep);
            const byDay = new Map();
            for (const item of list) {
                const key = dayKey(item.start);
                if (!byDay.has(key)) byDay.set(key, []);
                byDay.get(key).push(item);
            }
            const days = [...byDay.entries()].map(([key, items]) => {
                const label = items[0].start.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
                return `<section class="card day"><h2>${esc(label)}</h2><p class="hint">${items.length} run${items.length === 1 ? '' : 's'} · ${duration(items.reduce((t, { run }) => t + (run.elapsedMs ?? 0), 0))}</p>
                    ${dayTrack(items)}<div class="runs">${items.map(runCard).join('')}</div></section>`;
            }).join('');
            const select = (name, label) => `<label>${label} <select data-filter="${name}"><option value="">All</option>${options[name].map((value) => `<option value="${esc(value)}" ${filters[name] === value ? 'selected' : ''}>${esc(value)}</option>`).join('')}</select></label>`;
            const legend = Object.keys(APP_COLORS).filter((app) => all.some(({ run }) => run.app === app))
                .map((app) => `<span>${swatch(`fill:${APP_COLORS[app]}`)}${esc(app)}</span>`).join('');
            // In the dashboard's Runs tab, the tab already has the title.
            const embedded = document.documentElement.classList.contains('embed');
            root.innerHTML = `<p class="hint"><a href="index.html">← All runs (latency)</a></p>${embedded ? '' : '<h1>Doomscroll timeline</h1>'}
                <p class="sub">Every run in .agent-runs, newest first, after the runs scheduled for the next ${UPCOMING_DAYS} days · hover a bar for its stats, click it for its card</p>
                <div class="filters">${select('device', 'Phone')}${select('app', 'App')}${select('account', 'Account')}</div>
                ${totals(list, next)}<div class="legend">${legend}${planned.length ? `<span>${swatch('fill:var(--surface-1);stroke:var(--text-secondary);stroke-dasharray:3 2')}scheduled</span><span>${swatch('fill:var(--text-secondary);opacity:0.25')}may move ±1 h</span>` : ''}</div>
                ${next.length ? `<h2 class="section">Upcoming</h2>${upcomingDays(next)}<h2 class="section">Past runs</h2>` : ''}
                ${days || '<p class="hint">No runs match.</p>'}`;
            highlight();
        }
        function highlight() {
            root.querySelectorAll('.run.target').forEach((el) => el.classList.remove('target'));
            const match = /^#(run|plan)-(.*)$/.exec(location.hash);
            if (!match) return;
            const el = document.getElementById(`${match[1]}-${decodeURIComponent(match[2])}`);
            if (!el) return;
            const folded = el.closest('details');
            if (folded) folded.open = true;
            el.classList.add('target'); el.scrollIntoView({ block: 'center' });
        }
        root.addEventListener('change', (event) => {
            if (event.target.matches('select[data-filter]')) {
                filters[event.target.getAttribute('data-filter')] = event.target.value;
                render();
            }
        });
        window.addEventListener('hashchange', highlight);
        render();
    }

    if (kind === 'run' && runs[0]) runPage(runs[0]);
    else if (kind === 'timeline') timelinePage();
    else indexPage();
})();
