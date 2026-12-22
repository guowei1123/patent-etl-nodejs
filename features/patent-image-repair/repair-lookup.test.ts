import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getCompletedDrawingRepairs, getPatentDrawingKeys, getSmsCleanupPatent } from '../../lib/pg-db'

const query=vi.hoisted(()=>vi.fn())
vi.mock('../../lib/repair-db',()=>({getRepairPool:()=>({query})}))

describe('修复库专利匹配',()=>{
  beforeEach(()=>{query.mockReset()})
  it('读取已完成附图记录按批次和公开号匹配，首次未建表时返回空集合',async()=>{
    query.mockResolvedValueOnce({rows:[{name:null}]})
    expect(await getCompletedDrawingRepairs()).toEqual(new Set())
    query.mockResolvedValueOnce({rows:[{name:'cnipa.pdf_image_repair_backup'}]})
    query.mockResolvedValueOnce({rows:[{batch_id:'batch',publication_number:'CN114179471B'}]})
    expect(await getCompletedDrawingRepairs()).toEqual(new Set(['batch\0CN114179471B']))
    expect(query.mock.calls.at(-1)?.[0]).toContain('cardinality(b.new_image_ids)>0')
  })
  it.each([getSmsCleanupPatent,getPatentDrawingKeys])('按批次、公开号和类型匹配，区分未收录和重复记录 %s',async lookup=>{
    query.mockResolvedValueOnce({rows:[]})
    await expect(lookup('CN114179471B','batch')).rejects.toMatchObject({code:'REPAIR_PATENT_MISSING'})
    expect(query.mock.calls[0][0]).toContain('batch_id=$1')
    expect(query.mock.calls[0][1]).toEqual(['batch',expect.arrayContaining(['114179471','CN114179471']),'B'])
    query.mockResolvedValueOnce({rows:[{id:'a'},{id:'b'}]})
    await expect(lookup('CN114179471B','batch')).rejects.toThrow('匹配到 2 条')
  })
  it('同一件专利多张附图不算重复专利',async()=>{
    query.mockResolvedValueOnce({rows:[{id:'a',oss_key:'1'},{id:'a',oss_key:'2'}]})
    await expect(getPatentDrawingKeys('CN114179471B','batch')).resolves.toEqual(['1','2'])
  })
})
