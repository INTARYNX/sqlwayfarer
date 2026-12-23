/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

// === The job editor of the Agent tab ========================================
// A whole job on one screen: its properties, its steps in their order, its
// schedules. The fields are those of the other forms (AGENT_JOB_FORMS in
// agentCatalog.js), made by the manager; what is on screen is a draft. "Write
// script" sends it to database/agentJobEditor.js, which writes what differs from
// the server: nothing is run from here.

const JOB_EDITOR_CATALOG = (typeof module !== 'undefined' && module.exports) ? require('./agentCatalog') : { AGENT_JOB_FORMS };
const JOB_EDITOR_SCHEDULE = (typeof module !== 'undefined' && module.exports) ? require('./agentSchedule') : { scheduleFromForm, describeFrequency, nextRuns, scheduleText };

const jobEditorEscape = value => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// --- The steps, as data -------------------------------------------------------
// A step is known by its key, so that "go to step" follows a step that moves.

// Each step goes to the next one and the last one ends the job: the usual case.
function isLinear(steps) {
    return steps.every((step, index) => step.onSuccessAction === (index === steps.length - 1 ? '1' : '3'));
}

// Runs a change of the list of steps; a job whose steps follow each other still does after it.
function changeSteps(steps, change) {
    const linear = isLinear(steps);
    const result = change(steps.slice());
    if (linear) result.forEach((step, index) => { step.onSuccessAction = index === result.length - 1 ? '1' : '3'; });
    const keys = new Set(result.map(step => step.key));
    // The step to go to was deleted: the choice is asked again.
    for (const step of result) for (const side of ['onSuccessStep', 'onFailStep']) if (step[side] && !keys.has(step[side])) step[side] = '';
    return result;
}

function moveStep(steps, from, to) {
    if (to < 0 || to >= steps.length || from === to) return steps;
    return changeSteps(steps, list => {
        list.splice(to, 0, list.splice(from, 1)[0]);
        return list;
    });
}

// Where a step leads on success or on failure: a key, 'quit' or 'after the last one'.
function nextOf(steps, index, side) {
    const step = steps[index];
    const action = step[side === 'success' ? 'onSuccessAction' : 'onFailAction'];
    if (action === '4') return step[side === 'success' ? 'onSuccessStep' : 'onFailStep'] || null;
    if (action === '3') return index + 1 < steps.length ? steps[index + 1].key : 'after';
    return 'quit';
}

// What the Agent accepts but nobody wants, by step key: never reached, or no step after the last one.
function stepWarnings(steps, startKey) {
    const warnings = new Map();
    const seen = new Set();
    const queue = steps.length ? [steps.some(step => step.key === startKey) ? startKey : steps[0].key] : [];
    while (queue.length) {
        const key = queue.pop();
        const index = steps.findIndex(step => step.key === key);
        if (index < 0 || seen.has(key)) continue;
        seen.add(key);
        queue.push(nextOf(steps, index, 'success'), nextOf(steps, index, 'failure'));
    }
    steps.forEach((step, index) => {
        if (!seen.has(step.key)) warnings.set(step.key, 'Never reached: no step leads to it.');
        else if (['success', 'failure'].some(side => nextOf(steps, index, side) === 'after')) warnings.set(step.key, 'It goes to the next step, and it is the last one.');
    });
    return warnings;
}

function stepFlow(steps, index) {
    const say = side => {
        const step = steps[index];
        const action = step[side === 'success' ? 'onSuccessAction' : 'onFailAction'];
        if (action === '1') return 'the job succeeds';
        if (action === '2') return 'the job fails';
        const target = steps.findIndex(item => item.key === nextOf(steps, index, side));
        return target < 0 ? 'a step to choose' : `step ${target + 1}`;
    };
    return `then ${say('success')}, on failure ${say('failure')}`;
}

// The draft as the extension reads it: the steps by their numbers.
function draftToDesign(draft) {
    const place = key => draft.steps.findIndex(step => step.key === key) + 1;
    return {
        job: { ...draft.job },
        startStep: place(draft.startKey) || 1,
        steps: draft.steps.map(step => ({ ...step, onSuccessStep: place(step.onSuccessStep) || '', onFailStep: place(step.onFailStep) || '' })),
        schedules: draft.schedules.map(({ scheduleId, attach, values }) => ({ scheduleId: scheduleId || null, attach: !!attach, values: { ...values } }))
    };
}

// The draft a definition of the server starts, or the one of a new job (null).
function draftFrom(definition) {
    if (!definition) return { original: '', job: { jobName: '', enabled: '1' }, startKey: '', steps: [], schedules: [], nextKey: 1, dirty: false };
    const keyOf = id => (definition.steps.some(step => step.originalId === id) ? `s${id}` : '');
    return {
        original: definition.job.jobName,
        job: { ...definition.job },
        startKey: keyOf(definition.startStepId),
        steps: definition.steps.map(({ onSuccessStep, onFailStep, ...step }) => ({ ...step, key: keyOf(step.originalId), onSuccessStep: keyOf(onSuccessStep), onFailStep: keyOf(onFailStep) })),
        schedules: definition.schedules.map((item, index) => ({ ...item, key: `c${index}` })),
        nextKey: 1,
        dirty: false
    };
}

// --- The screen -----------------------------------------------------------------

class AgentJobEditor {
    constructor(manager) {
        this.manager = manager;
        this.drafts = new Map();
        this.draft = null;
        this.waiting = null;
        this.open = { step: null, schedule: null };
        this.el = document.createElement('div');
        this.el.className = 'job-editor';
        this.el.addEventListener('click', event => this.onClick(event));
        this.el.addEventListener('input', event => this.onInput(event));
        this.el.addEventListener('change', event => this.onInput(event));
    }

    // Shows a job; what was changed in it and not written yet is still there.
    show(jobName) {
        this.manager.showPane('JOB22', this.el);
        this.waiting = null;
        const draft = this.drafts.get(jobName);
        if (draft && draft.dirty) {
            this.start(draft);
            return;
        }
        this.read(jobName);
    }

    read(jobName) {
        this.drafts.delete(jobName);
        if (!jobName) {
            this.start(draftFrom(null));
            this.addStep();
            this.draft.dirty = false;
            this.showState();
            return;
        }
        this.draft = null;
        this.waiting = jobName;
        this.el.innerHTML = '<p class="management-empty">Reading the job…</p>';
        const key = this.manager.optionKey('jobDefinition', null, jobName);
        this.manager.optionCache.delete(key);
        this.manager.requestOptions([{ key, kind: 'jobDefinition', tableName: jobName }]);
    }

    // The lists of the server came: the job that is waited for may be among them.
    onOptions() {
        if (this.draft) this.fillSchedules();
        if (!this.waiting) return;
        const entry = this.manager.optionCache.get(this.manager.optionKey('jobDefinition', null, this.waiting));
        if (!entry) return;
        this.waiting = null;
        if (entry.error) this.el.innerHTML = `<p class="management-error">${jobEditorEscape(entry.error)}</p>`;
        else this.start(draftFrom(entry.definition));
    }

    // Another server: its jobs are not these ones.
    forget() {
        this.drafts.clear();
        this.draft = null;
        this.waiting = null;
        this.el.innerHTML = '<p class="management-empty">The connection changed: open the job again.</p>';
    }

    start(draft) {
        this.draft = draft;
        this.drafts.set(draft.original, draft);
        this.open = { step: null, schedule: null };
        this.el.innerHTML = `
            <div class="job-editor-bar">
                <span class="job-editor-state" role="status"></span>
                <button type="button" class="mgmt-btn" data-do="read" title="Forget these changes and read the job on the server"><i class="codicon codicon-discard"></i> ${draft.original ? 'Read again' : 'Start again'}</button>
                <button type="button" class="mgmt-run-btn" data-do="script" title="Write the T-SQL script in a new query tab - it is not run from here">Write script</button>
            </div>
            <section data-part="job"><h3>Properties</h3></section>
            <section data-part="steps"><h3>Steps <label class="job-editor-start">Start at <select data-do="start"></select></label>
                <button type="button" class="mgmt-btn" data-do="add-step"><i class="codicon codicon-add"></i> Add a step</button></h3><ol class="job-items"></ol></section>
            <section data-part="schedules"><h3>Schedules <select data-do="attach" aria-label="Attach an existing schedule"></select>
                <button type="button" class="mgmt-btn" data-do="add-schedule"><i class="codicon codicon-add"></i> New schedule</button></h3><ul class="job-items"></ul></section>
            <details data-part="notify"><summary>Notifications</summary></details>`;
        this.createForm('JOB22P', draft.job, this.part('job'));
        this.createForm('JOB22N', draft.job, this.part('notify'));
        this.manager.requestOptions([{ key: this.manager.optionKey('schedules', null, ''), kind: 'schedules' }]);
        this.renderSteps();
        this.renderSchedules();
        this.showState();
    }

    part(name) {
        return this.el.querySelector(`[data-part="${name}"]`);
    }

    // A form of the manager with these values. It is made again each time: nothing is left of another step.
    createForm(id, values, holder) {
        const action = JOB_EDITOR_CATALOG.AGENT_JOB_FORMS.find(item => item.id === id);
        if (id === 'JOB22S') this.fillTargets(action);
        const row = this.manager.createForm(action);
        holder.appendChild(row);
        this.manager.applyConditions(id);
        for (const param of action.params) if (values[param.name] !== undefined && values[param.name] !== null) this.manager.setParam(id, param.name, values[param.name]);
        return row;
    }

    // The steps "Go to step" can name.
    fillTargets(action) {
        const others = this.draft.steps.map((step, index) => ({ value: step.key, label: `${index + 1} — ${step.stepName || '(no name)'}` })).filter(option => option.value !== this.open.step);
        for (const param of action.params) if (param.name === 'onSuccessStep' || param.name === 'onFailStep') param.options = [{ value: '', label: 'Choose a step…' }, ...others];
    }

    // What the fields of a form hold goes in the draft. A value the list of the server does not know (a
    // database that is offline...) is only replaced when the user chooses another one.
    saveForm(id, target, changed) {
        const shown = this.manager.currentValues(id);
        for (const param of this.manager.actions.get(id).params) {
            const value = shown[param.name];
            if (value === undefined) target[param.name] = '';
            else if (!(param.source && param.name !== changed && target[param.name])) target[param.name] = value;
        }
    }

    touch() {
        this.draft.dirty = true;
        this.showState();
    }

    showState() {
        const state = this.el.querySelector('.job-editor-state');
        const name = this.draft.original;
        state.textContent = this.draft.dirty ? 'Changed here, not on the server: write the script, then run it.' : (name ? 'As it is on the server.' : 'A new job.');
        state.classList.toggle('changed', this.draft.dirty);
    }

    // --- Steps

    stepHead(index) {
        const step = this.draft.steps[index];
        const warning = stepWarnings(this.draft.steps, this.draft.startKey).get(step.key);
        const where = step.databaseName ? `${step.subsystem} · ${step.databaseName}` : step.subsystem;
        return `<span class="job-item-number">${index + 1}</span><span class="job-item-text"><span class="job-item-name">${jobEditorEscape(step.stepName || '(no name)')}</span>
            <span class="job-item-soft">${jobEditorEscape(where)} — ${jobEditorEscape(stepFlow(this.draft.steps, index))}</span>
            ${warning ? `<span class="job-item-warn"><i class="codicon codicon-warning" aria-hidden="true"></i> ${jobEditorEscape(warning)}</span>` : ''}</span>`;
    }

    renderSteps() {
        const list = this.part('steps').querySelector('.job-items');
        const { steps } = this.draft;
        const tool = (what, icon, title, disabled) => `<button type="button" class="job-item-tool" data-do="${what}" title="${title}" aria-label="${title}"${disabled ? ' disabled' : ''}><i class="codicon codicon-${icon}"></i></button>`;
        list.innerHTML = steps.length ? steps.map((step, index) => `<li class="job-item${step.key === this.open.step ? ' open' : ''}" data-key="${step.key}">
            <div class="job-item-line"><button type="button" class="job-item-head" data-do="open-step" aria-expanded="${step.key === this.open.step}">${this.stepHead(index)}</button>
            ${tool('up', 'arrow-up', 'Move up', index === 0)}${tool('down', 'arrow-down', 'Move down', index === steps.length - 1)}${tool('copy-step', 'copy', 'Duplicate')}${tool('delete-step', 'trash', 'Delete this step')}</div></li>`).join('')
            : '<li class="job-item-none">No step: the job does nothing.</li>';
        this.fillStart();
        if (this.open.step) {
            const item = list.querySelector(`[data-key="${this.open.step}"]`);
            if (item) this.createForm('JOB22S', steps.find(step => step.key === this.open.step), item);
        }
    }

    fillStart() {
        const start = this.el.querySelector('[data-do=start]');
        start.innerHTML = this.draft.steps.map((step, index) => `<option value="${step.key}">${index + 1} — ${jobEditorEscape(step.stepName || '(no name)')}</option>`).join('');
        if (!this.draft.steps.some(step => step.key === this.draft.startKey)) this.draft.startKey = this.draft.steps.length ? this.draft.steps[0].key : '';
        start.value = this.draft.startKey;
        start.closest('label').hidden = this.draft.steps.length < 2;
    }

    // The lines follow what is typed; the form that is being filled in is left alone.
    refreshHeads() {
        this.part('steps').querySelectorAll('.job-item').forEach((item, index) => { if (item.dataset.key) item.querySelector('.job-item-head').innerHTML = this.stepHead(index); });
        this.part('schedules').querySelectorAll('.job-item').forEach((item, index) => { if (item.dataset.key) item.querySelector('.job-item-head').innerHTML = this.scheduleHead(this.draft.schedules[index]); });
        this.fillStart();
    }

    addStep(copyOf) {
        const { draft } = this;
        const key = `n${draft.nextKey++}`;
        const base = copyOf || { subsystem: 'TSQL', databaseName: appState.currentDatabase || 'master', command: '', onSuccessAction: '1', onFailAction: '2', retryAttempts: '0', retryInterval: '1', outputFile: '', proxyName: '' };
        const step = { ...base, key, originalId: null, stepName: copyOf ? `${copyOf.stepName} (copy)` : `Step ${draft.steps.length + 1}` };
        const at = copyOf ? draft.steps.indexOf(copyOf) + 1 : draft.steps.length;
        draft.steps = changeSteps(draft.steps, list => { list.splice(at, 0, step); return list; });
        this.open.step = key;
        this.renderSteps();
        this.touch();
    }

    // --- Schedules

    scheduleHead(item) {
        const row = JOB_EDITOR_SCHEDULE.scheduleFromForm(item.values);
        const next = row ? JOB_EDITOR_SCHEDULE.nextRuns(row, this.manager.serverNow(), 1, undefined, item.nextRun ? Date.parse(item.nextRun.replace(' ', 'T') + 'Z') : undefined)[0] : undefined;
        const what = item.attach ? 'Attached as it is on the server' : (row ? JOB_EDITOR_SCHEDULE.describeFrequency(row) : 'Its first day is not filled in');
        const when = item.attach ? '' : (item.values.enabled === '0' ? 'disabled' : (next ? `next ${JOB_EDITOR_SCHEDULE.scheduleText(next)}` : ''));
        const others = item.jobCount > 1 ? `<span class="job-item-warn"><i class="codicon codicon-warning" aria-hidden="true"></i> Shared: a change is also for the ${item.jobCount - 1} other job${item.jobCount === 2 ? '' : 's'} that use${item.jobCount === 2 ? 's' : ''} it.</span>` : '';
        return `<span class="job-item-text"><span class="job-item-name">${jobEditorEscape(item.values.scheduleName || '(no name)')}</span>
            <span class="job-item-soft">${jobEditorEscape([what, when].filter(Boolean).join(' — '))}</span>${others}</span>`;
    }

    renderSchedules() {
        const list = this.part('schedules').querySelector('.job-items');
        const { schedules } = this.draft;
        list.innerHTML = schedules.length ? schedules.map(item => `<li class="job-item${item.key === this.open.schedule ? ' open' : ''}" data-key="${item.key}">
            <div class="job-item-line"><button type="button" class="job-item-head" data-do="open-schedule" aria-expanded="${item.key === this.open.schedule}"${item.attach ? ' disabled' : ''}>${this.scheduleHead(item)}</button>
            <button type="button" class="job-item-tool" data-do="detach" title="Take it off this job" aria-label="Take it off this job"><i class="codicon codicon-trash"></i></button></div></li>`).join('')
            : '<li class="job-item-none">No schedule: the job only runs when it is started.</li>';
        if (this.open.schedule) {
            const item = list.querySelector(`[data-key="${this.open.schedule}"]`);
            if (item) this.createForm('JOB22C', schedules.find(schedule => schedule.key === this.open.schedule).values, item);
        }
        this.fillSchedules();
    }

    // The schedules of the server that this job has not.
    fillSchedules() {
        const select = this.el.querySelector('[data-do=attach]');
        if (!select) return;
        const entry = this.manager.optionCache.get(this.manager.optionKey('schedules', null, ''));
        const used = new Set(this.draft.schedules.map(item => item.values.scheduleName));
        const names = [...new Set((entry && entry.options || []).map(option => option.value))].filter(name => !used.has(name));
        const html = `<option value="">Attach an existing one…</option>${names.map(name => `<option value="${jobEditorEscape(name)}">${jobEditorEscape(name)}</option>`).join('')}`;
        if (select.dataset.html !== html) {
            select.dataset.html = html;
            select.innerHTML = html;
        }
        select.hidden = names.length === 0;
    }

    addSchedule(values, attach) {
        const key = `n${this.draft.nextKey++}`;
        this.draft.schedules.push({ key, attach, values });
        this.open.schedule = attach ? null : key;
        this.renderSchedules();
        // A new one starts with the defaults of its form.
        if (!attach) this.saveForm('JOB22C', values);
        this.refreshHeads();
        this.touch();
    }

    // --- Events

    onInput(event) {
        const { draft } = this;
        if (!draft) return;
        const what = event.target.dataset.do;
        if (what === 'start' && event.type === 'change') {
            draft.startKey = event.target.value;
            this.refreshHeads();
            this.touch();
            return;
        }
        if (what === 'attach') {
            if (event.type === 'change' && event.target.value) this.addSchedule({ scheduleName: event.target.value }, true);
            return;
        }
        const row = event.target.closest('.mgmt-action');
        if (!row) return;
        this.manager.onParamChanged(event);
        const field = event.target.closest('[data-param]') || event.target.closest('.mgmt-control').querySelector('[data-param]');
        const id = row.dataset.action;
        const target = id === 'JOB22S' ? draft.steps.find(step => step.key === this.open.step) : (id === 'JOB22C' ? draft.schedules.find(item => item.key === this.open.schedule).values : draft.job);
        this.saveForm(id, target, field ? field.dataset.param : null);
        this.refreshHeads();
        this.touch();
    }

    onClick(event) {
        const button = event.target.closest('button[data-do]');
        if (!button) return;
        const what = button.dataset.do;
        if (what === 'script') return void this.write();
        if (what === 'read') return void this.read(this.draft.original);
        if (what === 'add-step') return void this.addStep();
        if (what === 'add-schedule') {
            const count = this.draft.schedules.length + 1;
            return void this.addSchedule({ scheduleName: `${this.draft.job.jobName || 'Job'} schedule${count > 1 ? ` ${count}` : ''}`.slice(-128) }, false);
        }
        const { key } = button.closest('.job-item').dataset;
        const { steps } = this.draft;
        const index = steps.findIndex(step => step.key === key);
        if (what === 'open-step') {
            this.open.step = this.open.step === key ? null : key;
            this.renderSteps();
            return;
        }
        if (what === 'open-schedule') {
            this.open.schedule = this.open.schedule === key ? null : key;
            this.renderSchedules();
            return;
        }
        if (what === 'copy-step') return void this.addStep(steps[index]);
        if (what === 'detach') {
            this.draft.schedules = this.draft.schedules.filter(item => item.key !== key);
            if (this.open.schedule === key) this.open.schedule = null;
            this.renderSchedules();
        } else {
            if (what === 'delete-step') {
                this.draft.steps = changeSteps(steps, list => list.filter(step => step.key !== key));
                if (this.open.step === key) this.open.step = null;
            } else this.draft.steps = moveStep(steps, index, index + (what === 'up' ? -1 : 1));
            this.renderSteps();
            // The step that moved keeps the focus: it is often moved again.
            const again = this.el.querySelector(`[data-key="${key}"] [data-do="${what}"]:not(:disabled)`);
            if (again) again.focus();
        }
        this.touch();
    }

    // --- The script

    // The first thing that is not right in the whole job, shown on its field.
    problem() {
        const { draft, manager } = this;
        const check = (id, values) => manager.validateAction(JOB_EDITOR_CATALOG.AGENT_JOB_FORMS.find(item => item.id === id), values);
        const job = check('JOB22P', draft.job);
        if (job) return { id: 'JOB22P', problem: job };
        for (const step of draft.steps) {
            const wrong = check('JOB22S', step);
            if (wrong) return { id: 'JOB22S', problem: wrong, open: () => { this.open.step = step.key; this.renderSteps(); } };
        }
        for (const item of draft.schedules) {
            const wrong = item.attach ? null : check('JOB22C', item.values);
            if (wrong) return { id: 'JOB22C', problem: wrong, open: () => { this.open.schedule = item.key; this.renderSchedules(); } };
        }
        const notify = check('JOB22N', draft.job);
        return notify ? { id: 'JOB22N', problem: notify, open: () => { this.part('notify').open = true; } } : null;
    }

    write() {
        const wrong = this.problem();
        if (wrong) {
            if (wrong.open) wrong.open();
            this.manager.showActionError(wrong.id, wrong.problem);
            return;
        }
        this.manager.setNote('Writing the script of the job in a new query tab…', '');
        vscode.postMessage({ command: 'agentScript', action: 'JOB22', database: null, params: { jobName: this.draft.original, design: draftToDesign(this.draft) } });
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { AgentJobEditor, isLinear, changeSteps, moveStep, stepWarnings, stepFlow, draftFrom, draftToDesign };
}
