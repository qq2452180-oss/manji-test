import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Input from '../src/components/BiographyRevisionInput.vue';
import { startWavRecording } from '../src/lib/wav-recording.js';
import { transcribeSpeech } from '../src/lib/api.js';

vi.mock('../src/lib/wav-recording.js', () => ({ startWavRecording: vi.fn() }));
vi.mock('../src/lib/api.js', () => ({ transcribeSpeech: vi.fn() }));

const wav = new Blob(['recording'], { type: 'audio/wav' });
let wrapper, recorder;

function render() {
  let instruction = '';
  const submit = vi.fn();
  wrapper = mount(Input, { attachTo: document.body, props: {
    modelValue: instruction,
    'onUpdate:modelValue': value => {
      instruction = value;
      wrapper.setProps({ modelValue: value });
    },
    onSubmit: () => submit(instruction),
  } });
  return submit;
}

function labels() {
  return wrapper.findAll('button').filter(b => b.isVisible()).map(b => b.text());
}

function button(label) {
  const found = wrapper.findAll('button').find(b => b.isVisible() && b.text() === label);
  expect(found, label).toBeDefined();
  return found;
}

async function click(label) {
  await button(label).trigger('click');
  await flushPromises();
}

function expectVoiceOnly() {
  expect(wrapper.find('textarea:not([readonly]):not([disabled])').exists()).toBe(false);
  expect(labels()).not.toContain('打字');
}

beforeEach(() => {
  recorder = { stop: vi.fn(() => wav), cancel: vi.fn() };
  startWavRecording.mockResolvedValue(recorder);
});
afterEach(() => {
  wrapper?.unmount();
  vi.resetAllMocks();
});

it('opens writing with the field focused and only the preview action', async () => {
  const submit = render();
  expect(labels()).toEqual(['语音输入', '打字']);
  await click('打字');
  const field = wrapper.get('textarea');
  expect(document.activeElement).toBe(field.element);
  expect(labels()).toEqual(['看改稿']);
  expect(button('看改稿').element.disabled).toBe(true);
  await field.setValue('请保留最后一句。');
  await click('看改稿');
  expect(submit).toHaveBeenCalledExactlyOnceWith('请保留最后一句。');
  expect(startWavRecording).not.toHaveBeenCalled();
  expect(transcribeSpeech).not.toHaveBeenCalled();
});

it('lets the user re-record, correct the transcript, and submit the edited text', async () => {
  const submit = render();
  const first = Promise.withResolvers();
  transcribeSpeech.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ text: '  保留最后一句。  ' });
  await click('语音输入');
  expect(startWavRecording).toHaveBeenCalledOnce();
  expectVoiceOnly();
  expect(transcribeSpeech).not.toHaveBeenCalled();

  await click('说好了，转成文字');
  expect(recorder.stop).toHaveBeenCalledOnce();
  expect(transcribeSpeech).toHaveBeenCalledOnce();
  expect(transcribeSpeech.mock.calls[0][0]).toBe(wav);
  expectVoiceOnly();
  expect(labels()).not.toContain('看改稿');
  first.resolve({ text: '删掉最后一句。' });
  await flushPromises();
  expect(wrapper.get('textarea').element.value).toBe('删掉最后一句。');
  expect(submit).not.toHaveBeenCalled();

  await click('重新录音');
  expect(startWavRecording).toHaveBeenCalledTimes(2);
  expectVoiceOnly();
  await click('说好了，转成文字');
  const field = wrapper.get('textarea');
  expect(field.element.value).toBe('保留最后一句。');
  await field.setValue('  ');
  expect(button('看改稿').element.disabled).toBe(true);
  await field.setValue('保留最后两句。');
  expect(submit).not.toHaveBeenCalled();
  await click('看改稿');
  expect(submit).toHaveBeenCalledExactlyOnceWith('保留最后两句。');
});

it('keeps an interrupted capture available for explicit transcription', async () => {
  const submit = render();
  await click('语音输入');
  startWavRecording.mock.calls[0][0].onInterrupted('麦克风已断开');
  await flushPromises();
  expect(transcribeSpeech).not.toHaveBeenCalled();
  expect(wrapper.text()).toContain('麦克风已断开');
  transcribeSpeech.mockResolvedValue({ text: '保留称呼。' });
  await click('说好了，转成文字');
  expect(wrapper.get('textarea').element.value).toBe('保留称呼。');
  expect(submit).not.toHaveBeenCalled();
});

it('discards any late microphone grant after leaving the page', async () => {
  const grant = Promise.withResolvers();
  startWavRecording.mockReturnValue(grant.promise);
  const submit = render();
  await click('语音输入');
  window.dispatchEvent(new Event('pagehide'));
  expect(startWavRecording.mock.calls[0][0].signal.aborted).toBe(true);
  grant.resolve(recorder);
  await flushPromises();
  expect(recorder.cancel).toHaveBeenCalled();
  expect(transcribeSpeech).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it('aborts the in-flight transcription on page exit and ignores its late result', async () => {
  const pending = Promise.withResolvers();
  transcribeSpeech.mockReturnValue(pending.promise);
  const submit = render();
  await click('语音输入');
  await click('说好了，转成文字');
  const { signal } = transcribeSpeech.mock.calls[0].at(-1);
  window.dispatchEvent(new Event('pagehide'));
  expect(signal.aborted).toBe(true);
  pending.resolve({ text: '不要写入这句' });
  await flushPromises();
  expect(wrapper.props('modelValue')).toBe('');
  expect(submit).not.toHaveBeenCalled();
});

it.each(['empty', 'network', 'permission'])('keeps the user in voice mode and retries after %s', async failure => {
  if (failure === 'permission') {
    startWavRecording.mockRejectedValueOnce(new DOMException('麦克风权限未开启', 'NotAllowedError'));
  } else if (failure === 'network') {
    transcribeSpeech.mockRejectedValueOnce(new Error('语音识别暂时不可用'));
  } else {
    transcribeSpeech.mockResolvedValueOnce({ text: '  ' });
  }
  const submit = render();
  await click('语音输入');
  if (failure !== 'permission') await click('说好了，转成文字');
  expectVoiceOnly();
  expect(labels()).toEqual(['重新录音']);
  expect(submit).not.toHaveBeenCalled();

  transcribeSpeech.mockResolvedValueOnce({ text: '按建议改。' });
  await click('重新录音');
  await click('说好了，转成文字');
  expect(submit).not.toHaveBeenCalled();
  await click('看改稿');
  expect(submit).toHaveBeenCalledExactlyOnceWith('按建议改。');
});
