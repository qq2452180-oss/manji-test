import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedInterviewPhoto from '../src/components/ConnectedInterviewPhoto.vue';
import { setAuthToken } from '../src/lib/api.js';
import { getInterviewPhoto } from '../src/lib/workflow-api.js';

vi.mock('../src/lib/workflow-api.js', () => ({ getInterviewPhoto: vi.fn() }));
const photo = () => new Blob(['image bytes'], { type: 'image/png' });
const deferred = () => { let resolve; return { promise: new Promise(done => { resolve = done; }), resolve }; };
const mountPhoto = (props = {}) => mount(ConnectedInterviewPhoto, { props: { sessionId: '41', mediaId: '9', ...props } });
beforeEach(() => {
  setAuthToken('photo-owner');
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:private-photo');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  getInterviewPhoto.mockReset().mockResolvedValue(photo());
});

describe('connected interview private photos', () => {
  it('shows the authenticated blob and revokes its URL when removed', async () => {
    const wrapper = mountPhoto({ index: 1 });
    expect(wrapper.get('[role="status"]').text()).toContain('正在读取图片');
    await flushPromises();
    expect(getInterviewPhoto).toHaveBeenCalledExactlyOnceWith('41', '9');
    expect(wrapper.get('img').attributes()).toMatchObject({ src: 'blob:private-photo', alt: '回忆照片 2' });
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.html()).not.toContain('/api/');
    wrapper.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:private-photo');
  });

  it.each(['inRing', 'zoomable'])('reuses the private image when enlarged with %s', async mode => {
    const wrapper = mountPhoto({ [mode]: true }); await flushPromises();
    const thumb = wrapper.get('.photo-thumb');
    expect(thumb.find('svg').exists()).toBe(mode === 'inRing');
    await thumb.trigger('click');
    const dialog = wrapper.get('dialog');
    expect(dialog.element.open).toBe(true);
    expect(dialog.get('img').attributes('src')).toBe('blob:private-photo');
    await dialog.get('button').trigger('click');
    expect(dialog.element.open).toBe(false);
    expect(getInterviewPhoto).toHaveBeenCalledTimes(1);
    await thumb.trigger('click');
    setAuthToken('different-owner'); await flushPromises();
    expect(wrapper.find('dialog').exists()).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-photo');
  });

  it('offers a bounded retry after reading the image fails', async () => {
    getInterviewPhoto.mockRejectedValueOnce(new Error('网络暂时不可用'));
    const wrapper = mountPhoto(); await flushPromises();
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.get('button').text()).toContain('点击重试');
    const pending = deferred(); getInterviewPhoto.mockReturnValueOnce(pending.promise);
    await wrapper.get('button').trigger('click');
    expect(wrapper.find('button').exists()).toBe(false);
    pending.resolve(photo()); await flushPromises();
    expect(getInterviewPhoto).toHaveBeenCalledTimes(2);
    expect(wrapper.get('img').attributes('src')).toBe('blob:private-photo');
  });

  it('revokes a broken image before letting the user retry', async () => {
    const wrapper = mountPhoto(); await flushPromises();
    await wrapper.get('img').trigger('error');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-photo');
    expect(wrapper.find('img').exists()).toBe(false);
    await wrapper.get('button').trigger('click'); await flushPromises();
    expect(getInterviewPhoto).toHaveBeenCalledTimes(2);
    expect(wrapper.find('img').exists()).toBe(true);
  });

  it('ignores an old response when the session and photo change', async () => {
    const old = deferred(); getInterviewPhoto.mockReturnValueOnce(old.promise);
    const wrapper = mountPhoto();
    await wrapper.setProps({ sessionId: '42', mediaId: '10' }); await flushPromises();
    expect(getInterviewPhoto).toHaveBeenLastCalledWith('42', '10');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    old.resolve(photo()); await flushPromises();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(wrapper.get('img').attributes('src')).toBe('blob:private-photo');
    await wrapper.setProps({ mediaId: '11' }); await flushPromises();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-photo');
    expect(getInterviewPhoto).toHaveBeenLastCalledWith('42', '11');
  });

  it.each(['unmount', 'account change', 'away and back'])('ignores a late image after %s', async reason => {
    const pending = deferred(); getInterviewPhoto.mockReturnValueOnce(pending.promise);
    const wrapper = mountPhoto(); await flushPromises();
    if (reason === 'unmount') wrapper.unmount();
    else {
      setAuthToken('different-owner');
      if (reason === 'away and back') setAuthToken('photo-owner');
    }
    pending.resolve(photo()); await flushPromises();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(getInterviewPhoto).toHaveBeenCalledTimes(1);
    if (reason !== 'unmount') {
      expect(wrapper.find('img').exists()).toBe(false);
      expect(wrapper.text()).toContain('照片已隐藏');
      expect(wrapper.find('button').exists()).toBe(false);
    }
  });

  it('immediately hides and revokes a displayed photo on account change', async () => {
    const wrapper = mountPhoto(); await flushPromises();
    setAuthToken('different-owner'); await flushPromises();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:private-photo');
    expect(wrapper.find('img').exists()).toBe(false);
    expect(getInterviewPhoto).toHaveBeenCalledTimes(1);
  });
});
