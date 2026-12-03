export function createTimerFields({ timer, defaults, isBusy = () => false, onChange = () => {} }) {
    const element = document.createElement('div'); element.className = 'coding-timer-fields';
    const enabledLabel = document.createElement('label');
    const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.checked = timer.enabled; enabled.name = 'timerEnabled';
    enabledLabel.append(enabled, document.createTextNode(' Timer enabled'));
    const intervalLabel = document.createElement('label'); intervalLabel.textContent = 'Check interval'; intervalLabel.htmlFor = 'codingTimerInterval';
    const interval = document.createElement('input'); interval.id = 'codingTimerInterval'; interval.type = 'number'; interval.min = '1'; interval.step = 'any';
    interval.value = timer.intervalMinutes; interval.className = 'form-input'; interval.required = true;
    const unit = document.createElement('select'); unit.className = 'form-input'; unit.setAttribute('aria-label', 'Interval unit');
    for (const [value, label] of [['1', 'Minutes'], ['60', 'Hours']]) { const option = document.createElement('option'); option.value = value; option.textContent = label; unit.append(option); }
    const intervalRow = document.createElement('div'); intervalRow.className = 'coding-timer-interval'; intervalRow.append(interval, unit);
    const promptLabel = document.createElement('label'); promptLabel.textContent = 'Custom prompt'; promptLabel.htmlFor = 'codingTimerPrompt';
    const prompt = document.createElement('textarea'); prompt.id = 'codingTimerPrompt'; prompt.className = 'form-input'; prompt.rows = 3; prompt.maxLength = 8000;
    prompt.value = timer.prompt; prompt.placeholder = defaults.prompt;
    const read = () => ({ enabled: enabled.checked, intervalMinutes: Number(interval.value) * Number(unit.value), prompt: prompt.value.trim() || defaults.prompt });
    function update() {
        enabled.disabled = prompt.disabled = isBusy();
        interval.disabled = unit.disabled = isBusy() || !enabled.checked;
        interval.min = String(1 / Number(unit.value));
    }
    const changed = () => { update(); onChange(read()); };
    element.addEventListener('input', changed); element.addEventListener('change', changed);
    element.append(enabledLabel, intervalLabel, intervalRow, promptLabel, prompt); update();
    return { element, read, update,
        restore() { enabled.checked = defaults.enabled; interval.value = defaults.intervalMinutes; unit.value = '1'; prompt.value = defaults.prompt; changed(); },
        validationError() {
            const { intervalMinutes } = read();
            return Number.isInteger(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 10080
                ? '' : 'Choose an interval from 1 minute to 7 days, in whole minutes.';
        },
    };
}

export function createTimerForm(container, { timer, defaults, save, cancel, isBusy = () => false }) {
    let confirmation = null;
    const form = document.createElement('form'); form.className = 'coding-session-config coding-timer-form';
    const fields = createTimerFields({ timer, defaults, isBusy });
    const explanation = document.createElement('p'); explanation.className = 'coding-session-caption'; explanation.textContent = 'A completed task, an error, or no valid answer within 10 minutes closes the processes.';
    const state = document.createElement('p'); state.className = 'coding-session-caption';
    state.textContent = timer.error || (timer.responseDeadline ? `Waiting for a response until ${new Date(timer.responseDeadline).toLocaleTimeString()}`
        : timer.nextCheckAt ? `Next check: ${new Date(timer.nextCheckAt).toLocaleTimeString()}` : timer.reason || `Timer ${timer.enabled ? timer.state || 'enabled' : 'disabled'}`);
    const error = document.createElement('p'); error.className = 'coding-session-field-error'; error.setAttribute('role', 'alert');
    const actions = document.createElement('div'); actions.className = 'coding-session-form-footer';
    const button = (label, type, action) => { const element = document.createElement('button'); element.type = type; element.className = 'gray-button'; element.textContent = label; if (action) element.addEventListener('click', action); actions.append(element); return element; };
    const controls = [];
    controls.push(button('Restore defaults', 'button', () => fields.restore()));
    controls.push(button('Cancel', 'button', cancel)); controls.push(button('Save', 'submit'));
    const draft = fields.read;
    const initial = draft();
    const hasChanges = () => Object.entries(draft()).some(([key, value]) => value !== initial[key]);
    function update() {
        fields.update();
        controls.forEach(control => { control.disabled = isBusy(); });
    }
    async function submit() {
        if (isBusy()) return false;
        const value = draft();
        error.textContent = fields.validationError();
        if (error.textContent) return false;
        if (!form.reportValidity()) return false;
        error.textContent = '';
        controls.forEach(control => { control.disabled = true; });
        try { return await save(value); }
        catch (failure) { error.textContent = failure.message; return false; }
        finally { update(); }
    }
    function confirmLeave() {
        if (confirmation) return confirmation.promise;
        const dialog = document.createElement('dialog'); dialog.className = 'modal coding-timer-unsaved-dialog';
        dialog.setAttribute('role', 'alertdialog'); dialog.setAttribute('aria-labelledby', 'codingTimerUnsavedTitle');
        const heading = document.createElement('h2'); heading.id = 'codingTimerUnsavedTitle'; heading.className = 'modal-title'; heading.textContent = 'You have unsaved changes';
        const footer = document.createElement('div'); footer.className = 'modal-actions';
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        const finish = choice => {
            if (confirmation?.dialog !== dialog) return;
            confirmation = null; dialog.close(); dialog.remove(); resolve(choice);
        };
        for (const [label, choice] of [['Discard', 'discard'], ['Save', 'save']]) {
            const button = document.createElement('button'); button.type = 'button'; button.className = choice === 'save' ? 'general-button' : 'gray-button'; button.textContent = label;
            button.addEventListener('click', () => finish(choice)); footer.append(button);
        }
        dialog.append(heading, footer); form.append(dialog);
        confirmation = { dialog, promise, finish };
        dialog.addEventListener('cancel', event => { event.preventDefault(); finish('cancel'); });
        dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
        dialog.showModal(); footer.lastElementChild.focus();
        return promise;
    }
    form.addEventListener('submit', event => { event.preventDefault(); void submit(); });
    form.append(fields.element, explanation, state, error, actions);
    container.append(form); update();
    return { update, hasChanges, confirmLeave, save: submit, dispose() { confirmation?.finish('cancel'); form.remove(); } };
}
