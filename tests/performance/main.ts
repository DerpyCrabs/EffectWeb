import { styleWork, styleSemantics } from '../fixtures/reconciliationPerformance';
import { windowWork } from '../fixtures/reconciliationPerformanceFixture';
import { callbackWork, regionWork, selectionWork } from '../fixtures/callbackInvalidationFixture';
const fixture = { styleWork, styleSemantics, windowWork, callbackWork, regionWork, selectionWork };
declare global {
  interface Window {
    performanceFixture: typeof fixture;
  }
}
window.performanceFixture = fixture;
