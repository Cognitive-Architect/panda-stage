export const STORY_STATES = {
  'no-contact': '未接触', opportunity: '有机会', saw: '看见', heard: '听见', noticed: '察觉',
  recognized: '识别', suspects: '怀疑', misread: '误会', confirmed: '确认', concealed: '知情隐瞒',
  pretends: '装不知', unaware: '不知情（此处）',
} as const;
export const STORY_FUNCTIONS = {
  information: '信息交代', 'first-sight': '首次见物', handover: '转交', action: '后续行动',
  setup: '伏笔', misdirection: '误导', reversal: '反转',
} as const;
export const DISCLOSURES = { hint: '暗示', 'strong-inference': '强推断', explicit: '明示' } as const;
