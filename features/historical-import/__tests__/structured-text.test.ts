import { expect, it } from 'vitest'
import { historicalClaims, historicalDescription } from '../structured-text'

it('按标题分章并沿用批次解析器的发明内容及文献引用规则', () => {
  const result = historicalDescription([
    '技术领域', '涉及电池。', '背景技术', '公开号CN12345678A。',
    '实用新型内容', '要解决的技术问题是散热。', '采用如下技术方案。', '有益效果是降温。',
    '附图说明：图1为结构图', '具体实施方式', '本例介绍背景技术的用途。',
  ].join('\r\n'))
  expect(result).toMatchObject({
    technical_field: '涉及电池。',
    background_art: '公开号CN12345678A。',
    referenced_documents: ['CN12345678'],
    technical_problem: '要解决的技术问题是散热。',
    technical_solution: '采用如下技术方案。',
    beneficial_effect: '有益效果是降温。',
    drawings_description: '图1为结构图',
    embodiment: '本例介绍背景技术的用途。',
  })
})
it('未识别标题时保留原文', () => {
  expect(historicalDescription('涉及背景技术。')).toEqual({ embodiment: '涉及背景技术。' })
})
it('识别历史来源的括号和编号标题', () => {
  expect(historicalDescription('【技术领域】\n机械\n（二）背景技术\n旧结构\n三，实用新型内容\n新结构'))
    .toMatchObject({ technical_field: '机械', background_art: '旧结构', disclosure: '新结构' })
})
it('保留多行权项，识别从属项并避免将小数当作编号', () => {
  expect(historicalClaims('权利要求书\n1.一种设备，包括：\n1.5毫米的板。\n２．根据权利要求1所述的设备。')).toEqual([
    { claim_num: 1, claim_text: '一种设备，包括：\n1.5毫米的板。', is_independent: true },
    { claim_num: 2, claim_text: '根据权利要求1所述的设备。', is_independent: false },
  ])
  expect(historicalClaims('1.一种设备\n3.另一种设备')).toEqual([])
  expect(historicalClaims('未编号全文')).toEqual([])
})
