// The registry: step id -> function. The ids are the section 7 ids of the plan (A9 and A26 are run by the HTTP step and the
// browser test respectively), the three preparation steps P0, P1 and P2 and the two steps B0 and B1 around the browser spec.
import * as alerts from './alerts.mjs';
import * as browser from './browser.mjs';
import * as facts from './facts.mjs';
import * as files from './files.mjs';
import * as learning from './learning.mjs';
import * as misc from './misc.mjs';
import * as perf from './perf.mjs';
import * as switchSteps from './switch.mjs';

export const REGISTRY = Object.freeze({
    P0: learning.P0, P1: learning.P1, P2: learning.P2, B0: browser.B0, B1: browser.B1,
    A1: facts.A1, A2: facts.A2, A3: learning.A3, A4: switchSteps.A4, A5: switchSteps.A5, A6: alerts.A6, A7: files.A7, A8: facts.A8,
    A9: switchSteps.A9http, A10a: misc.A10a, A10b: misc.A10b, A11: alerts.A11, A12: perf.A12, A13: learning.A13, A14: perf.A14,
    A15: learning.A15, A16: switchSteps.A16, A17: learning.A17, A18: learning.A18, A19: misc.A19, A20: perf.A20, A21: facts.A21,
    A22: facts.A22, A23: files.A23, A24: files.A24, A25: misc.A25, A26: misc.A9browser, A27: facts.A27, A28: files.A28,
    A29: switchSteps.A29, A30: files.A30, A31: alerts.A31, A32: misc.A32, A33: facts.A33, A34: learning.A34, A35: learning.A35,
    A36: alerts.A36, A37: misc.A37, A38: files.A38, A39: switchSteps.A39, A23stall: misc.A23stall,
});
