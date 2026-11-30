import { expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import SelectedInterviewPhoto from '../src/components/SelectedInterviewPhoto.vue';

it('keeps an unpreviewable photo removable and tries the replacement preview', async () => {
  const wrapper = mount(SelectedInterviewPhoto, { props: {
    file: new File(['photo'], '家人.heic', { type: 'image/heic' }), previewUrl: 'blob:heic',
  } });
  await wrapper.get('img').trigger('error');
  expect(wrapper.find('img').exists()).toBe(false);
  expect(wrapper.get('[role="status"]').text()).toBe('无法预览，仍可发送');
  expect(wrapper.text()).toContain('家人.heic');
  await wrapper.get('button').trigger('click');
  expect(wrapper.emitted('remove')).toHaveLength(1);

  await wrapper.setProps({ file: new File(['photo'], '合影.jpg', { type: 'image/jpeg' }), previewUrl: 'blob:jpeg' });
  expect(wrapper.get('img').attributes('src')).toBe('blob:jpeg');
  expect(wrapper.find('[role="status"]').exists()).toBe(false);
});
