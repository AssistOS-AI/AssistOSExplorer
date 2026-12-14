// Searchable workflow selector; eligibility comes from the server's workflow catalog.
export function initWorkflowFilter({ root, onChange, onRetry }) {
    const trigger = root.querySelector('button');
    const value = root.querySelector('#robotWorkflowFilterValue');
    const popup = root.querySelector('.workflow-filter-popup');
    const search = root.querySelector('input');
    const list = root.querySelector('[role="listbox"]');
    const message = root.querySelector('[role="status"]');
    const retry = root.querySelector('.workflow-filter-retry');
    let workflows = [], selected = '', state = 'loading', active = -1, choices = [];

    function render() {
        value.textContent = selected ? workflows.find(item => item.id === selected)?.name
            || (state === 'loading' ? 'Loading workflow…' : 'Unavailable workflow') : 'All workflows';
        trigger.title = value.textContent;
        const query = search.value.trim().toLocaleLowerCase();
        choices = [{ id: '', name: 'All workflows' }, ...workflows.filter(item => item.name.toLocaleLowerCase().includes(query))];
        list.replaceChildren();
        active = Math.min(active, choices.length - 1);
        choices.forEach((choice, index) => {
            const option = document.createElement('div');
            option.id = `robotWorkflowOption-${index}`;
            option.setAttribute('role', 'option');
            option.setAttribute('aria-selected', String(choice.id === selected));
            option.className = 'workflow-filter-option';
            option.classList.toggle('active', index === active);
            option.textContent = choice.name;
            option.title = choice.name;
            option.addEventListener('mousedown', event => event.preventDefault());
            option.addEventListener('click', () => choose(index));
            list.append(option);
        });
        message.textContent = state === 'loading' ? 'Loading workflows…' : state === 'error' ? 'Could not load workflows.'
            : choices.length === 1 ? (query ? 'No workflows match your search.' : 'No workflows available.') : '';
        message.hidden = !message.textContent;
        retry.hidden = state !== 'error';
        updateActive();
    }
    function updateActive() {
        Array.from(list.children).forEach((option, index) => option.classList.toggle('active', index === active));
        if (active < 0) search.removeAttribute('aria-activedescendant');
        else {
            search.setAttribute('aria-activedescendant', list.children[active].id);
            if (!popup.hidden) list.children[active].scrollIntoView({ block: 'nearest' });
        }
    }
    function close(focus = false) {
        popup.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        search.setAttribute('aria-expanded', 'false');
        search.removeAttribute('aria-activedescendant');
        if (focus) trigger.focus();
    }
    function open() {
        search.value = '';
        active = -1;
        popup.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        search.setAttribute('aria-expanded', 'true');
        render();
        const rect = trigger.getBoundingClientRect();
        popup.style.position = 'fixed';
        popup.style.top = `${rect.bottom + 6}px`;
        popup.style.left = `${Math.max(16, Math.min(rect.left, window.innerWidth - popup.offsetWidth - 16))}px`;
        search.focus();
    }
    function choose(index) {
        if (!choices[index]) return;
        selected = choices[index].id;
        close(true);
        render();
        onChange(selected);
    }
    trigger.addEventListener('click', () => popup.hidden ? open() : close());
    trigger.addEventListener('keydown', event => {
        if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); open(); }
    });
    search.addEventListener('input', () => { active = -1; render(); });
    search.addEventListener('keydown', event => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            // Home/End retain text-editing behavior unless an option is already active.
            if (['Home', 'End'].includes(event.key) && active < 0) return;
            event.preventDefault();
            active = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
                : active < 0 ? (event.key === 'ArrowDown' ? 0 : choices.length - 1)
                    : (active + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
            updateActive();
        } else if (event.key === 'Enter' && active >= 0) { event.preventDefault(); choose(active); }
    });
    root.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !popup.hidden) { event.preventDefault(); event.stopPropagation(); close(true); }
    });
    root.addEventListener('focusout', event => { if (!root.contains(event.relatedTarget)) close(); });
    document.addEventListener('pointerdown', event => { if (!root.contains(event.target)) close(); });
    document.addEventListener('scroll', event => { if (!root.contains(event.target)) close(); }, true);
    window.addEventListener('resize', () => close());
    retry.addEventListener('click', () => onRetry());
    render();
    return {
        setValue(id) { if (selected !== (id || '')) { selected = id || ''; render(); } },
        setWorkflows(items, status = 'ready') {
            if (document.activeElement === retry) search.focus();
            workflows = [...items].sort((a, b) => a.name.localeCompare(b.name));
            state = status;
            render();
        },
    };
}
