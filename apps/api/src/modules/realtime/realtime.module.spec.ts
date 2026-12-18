import { appSetups } from '../../core/http/http-setup.js';
import { setupRealtime } from './realtime.adapter.js';
import './realtime.module.js';

describe('RealtimeModule', () => {
  it('sets its socket adapter on the app main.ts starts', () => {
    expect(appSetups.get('realtime')).toBe(setupRealtime);
  });
});
