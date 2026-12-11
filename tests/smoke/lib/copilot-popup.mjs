// Observe both operations immediately: click auto-wait can outlast the popup timeout.
export async function clickAndWaitForPopup(page, button, timeout, now = () => Date.now()) {
    const started = now();
    let clickFinished = false;
    let popupSeen = false;
    try {
        const [popup] = await Promise.all([
            page.waitForEvent('popup', { timeout }).then(value => { popupSeen = true; return value; }),
            button.click({ timeout }).then(() => { clickFinished = true; }),
        ]);
        return popup;
    } catch (error) {
        throw new Error(`Copilot popup launch failed after ${now() - started}ms (popup timeout ${timeout}ms; click completed: ${clickFinished}; popup observed: ${popupSeen}).`, { cause: error });
    }
}
