import { ref } from 'vue';
import { getAuthToken } from '../lib/api.js';
import { createCallSubtitles } from '../lib/call-subtitles.js';
import { createSeedVoice } from '../lib/seed-voice.js';

export function useConnectedVoice({ onSessionChange = async () => {}, onError = () => {} } = {}) {
  const phase = ref('idle'), agentState = ref(0), caption = ref(''), level = ref(0), settling = ref(false);
  const subtitles = createCallSubtitles({ onChange: value => { caption.value = value; } });
  let active, disposed = false;

  function setAgentState(state) {
    level.value = 0;
    agentState.value = state;
  }

  function resetMedia() {
    setAgentState(0);
    subtitles.reset();
  }

  function current(call) {
    return !disposed && active === call && (!call.owner || call.owner === getAuthToken());
  }

  function fail(call, error) {
    if (!current(call)) return;
    active = null;
    call.transport.close();
    resetMedia();
    settling.value = false;
    phase.value = 'error';
    onError(error);
  }

  function refresh(call) {
    // Serialize history reads when a second turn is saved before a GET returns.
    call.refresh = call.refresh.catch(() => {}).then(async () => {
      if (current(call)) await onSessionChange();
    });
    return call.refresh;
  }

  function receive(call, event) {
    if (!current(call) || settling.value) return;
    switch (event.type) {
      case 'ready':
      case 'listening':
        setAgentState(1);
        break;
      case 'speaking':
        setAgentState(3);
        break;
      case 'interrupt':
        subtitles.clear({ roundId: call.captionRound });
        call.captionRound = null;
        call.nextRound = true;
        setAgentState(1);
        break;
      case 'caption':
        if (event.role === 'user') call.nextRound = true;
        if (event.role === 'assistant') {
          if (call.nextRound) { call.round++; call.nextRound = false; }
          const roundId = event.turn_id == null ? 'local:' + call.round : 'remote:' + event.turn_id;
          if (call.captionRound !== roundId) {
            if (call.seenRounds.has(roundId)) return;
            call.seenRounds.add(roundId);
            call.captionRound = roundId;
          }
          subtitles.accept({ text: event.text, roundId });
        }
        break;
      case 'turn.saved':
        call.nextRound = true;
        void refresh(call).catch(error => { if (!settling.value) fail(call, error); });
        break;
      case 'error':
        fail(call, Object.assign(new Error(event.message || '语音服务暂时不可用。'), { status: event.status, code: event.code }));
        break;
      case 'stopped':
        // An idle timeout can end a remote call before the user presses pause.
        resetMedia();
        phase.value = 'paused';
        void finish(call, true);
        break;
    }
  }

  function prepareCall() {
    if (disposed) throw new Error('通话页面已关闭。');
    if (active) return active;
    const call = { owner: null, round: 1, nextRound: false, seenRounds: new Set(), refresh: Promise.resolve() };
    call.transport = createSeedVoice({
      onAudioLevel: (microphone, playback) => {
        if (current(call) && !settling.value) level.value = agentState.value === 3 ? playback : microphone;
      },
      onError: error => fail(call, error),
      onEvent: event => receive(call, event),
    });
    active = call;
    return call;
  }

  function prepareMicrophone() { return prepareCall().transport.prepareMicrophone(); }

  function start(sessionId, options = {}) {
    if (disposed || settling.value) return Promise.resolve(false);
    const call = prepareCall();
    if (call.starting) return call.starting;
    if (phase.value === 'connected') return Promise.resolve(true);
    call.owner = getAuthToken();
    if (!call.owner) {
      fail(call, new Error('请重新登录后继续讲述。'));
      return Promise.resolve(false);
    }
    phase.value = 'connecting';
    call.starting = (async () => {
      try {
        await call.transport.connect(sessionId, { ...options, owner: call.owner });
        if (!current(call) || settling.value) return false;
        phase.value = 'connected';
        return true;
      } catch (error) {
        if (!settling.value) fail(call, error);
        return false;
      }
    })();
    return call.starting;
  }

  function stop({ unload = false, refreshSession = true } = {}) {
    const call = active;
    resetMedia();
    phase.value = 'paused';
    if (!call) return Promise.resolve(true);
    if (unload) {
      active = null;
      settling.value = false;
      void call.transport.stop({ unload: true }).catch(() => {});
      return Promise.resolve(false);
    }
    return finish(call, false, refreshSession);
  }

  function finish(call, serverStopped, refreshSession = true) {
    if (call.stopping) return call.stopping;
    settling.value = true;
    call.stopping = (async () => {
      try {
        if (serverStopped) call.transport.close();
        else await call.transport.stop({ unload: false });
        if (refreshSession && call.owner && current(call)) await refresh(call);
        return current(call);
      } catch (error) {
        fail(call, error);
        return false;
      } finally {
        if (active === call) { active = null; settling.value = false; }
      }
    })();
    return call.stopping;
  }

  function dispose() { void stop({ unload: true }); disposed = true; }
  return { phase, agentState, caption, level, settling, prepareMicrophone, start, stop, dispose };
}
