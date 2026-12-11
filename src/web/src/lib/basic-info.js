export const genders = [{ value: 'male', label: '男' }, { value: 'female', label: '女' }];
export const occupations = ['教师', '医护人员', '工人', '农民', '军人', '机关或事业单位工作人员', '企业职员', '个体经营者', '司机或运输从业者', '餐饮或服务从业者', '技术人员', '文艺工作者', '家庭照护者', '其他'];

export function formatBasicInfo(profile) {
  if (!profile) return '';
  const gender = genders.find(item => item.value === profile.gender)?.label;
  const decade = profile.birth_decade ? `${profile.birth_decade} 后` : '';
  return [profile.real_name, decade, gender, profile.occupation].filter(Boolean).join(' · ');
}
