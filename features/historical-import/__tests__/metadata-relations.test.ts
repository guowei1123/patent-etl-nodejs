import { describe, expect, it, vi } from 'vitest'
import { writeMetadataRelations } from '../metadata-relations'
import { configSchema } from '../model'

describe('批量写入专利关联信息', () => {
  it('新建任务和复用旧列名均读取当前权利人及对应地址', () => {
    for (const columns of [{}, { assignee: '受让人', assigneeAddress: '受让人地址' }]) {
      expect(configSchema.parse({ stage: 'metadata', excelPath: 'test.xlsx', columns }).columns)
        .toMatchObject({ assignee: '当前权利人', assigneeAddress: '当前专利权人地址' })
    }
  })
  it('全新专利不扫描旧关联表，仍对输入去重', async () => {
    const query = vi.fn()
    await writeMetadataRelations(
      { query } as never,
      'new',
      { applicant: '甲;甲', inventor: '张三;张三', ipc: 'h01m 1/00;H01M1/00' },
      true,
    )
    expect(query).toHaveBeenCalledTimes(3)
    for (const [sql] of query.mock.calls) {
      expect(sql).not.toContain('existing')
      expect(sql).not.toContain('NOT EXISTS')
    }
    expect(query.mock.calls[0][1]).toEqual(['new', ['甲']])
  })
  it('多人多分类仅用三条 SQL，去掉输入重复且保留名称和首个分类写法', async () => {
    const query = vi.fn()
    await writeMetadataRelations({ query } as never, 'patent', {
      applicant: '甲公司；乙公司;甲公司',
      inventor: '张三\n李四；张三;王五',
      ipc: ' h01m 10/00；H01M10/00; B60L 1/00 ',
    })
    expect(query).toHaveBeenCalledTimes(3)
    expect(query.mock.calls[0][1]).toEqual(['patent', ['甲公司', '乙公司']])
    expect(query.mock.calls[1][1]).toEqual(['patent', ['张三', '李四', '王五']])
    expect(query.mock.calls[2][1]).toEqual([
      'patent',
      ['h01m 10/00', 'B60L 1/00'],
      ['H01M10/00', 'B60L1/00'],
    ])
    for (const [sql] of query.mock.calls)
      expect(sql).toContain('AS MATERIALIZED')
  })
  it('空字段不发 SQL，不会清空已有人员或分类', async () => {
    const query = vi.fn()
    await writeMetadataRelations({ query } as never, 'patent', {
      applicant: ' ; ',
      inventor: '',
      ipc: '\n；',
    })
    expect(query).not.toHaveBeenCalled()
  })
  it('关联写入失败向上传递，交由整件专利事务回滚', async () => {
    const query = vi.fn().mockRejectedValue(new Error('db failure'))
    await expect(
      writeMetadataRelations({ query } as never, 'patent', {
        applicant: '公司',
        inventor: '姓名',
        ipc: '',
      }),
    ).rejects.toThrow('db failure')
    expect(query).toHaveBeenCalledTimes(1)
  })
})
