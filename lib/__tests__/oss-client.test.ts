import { beforeEach, describe, expect, it, vi } from 'vitest'

const ossMock = vi.hoisted(() => ({
  get: vi.fn(),
  head: vi.fn(),
  list: vi.fn(),
  put: vi.fn(),
}))
const minioMock = vi.hoisted(() => ({ statObject: vi.fn(), setRequestOptions: vi.fn(),makeRequestAsync:vi.fn(),getBucketVersioning:vi.fn() }))
vi.mock('minio', () => ({ Client: vi.fn(function () { return minioMock }) }))

vi.mock('ali-oss', () => ({
  default: vi.fn(function OSS() {
    return ossMock
  }),
}))

describe('oss client patent images', () => {
  beforeEach(() => {
    vi.resetModules()
    for (const mock of Object.values(ossMock)) mock.mockReset()
    process.env.CNIPA_OSS_ACCESS_KEY_ID = 'id'
    process.env.CNIPA_OSS_ACCESS_KEY_SECRET = 'secret'
    process.env.CNIPA_OSS_BUCKET_NAME = 'bucket'
    process.env.IMAGE_UPLOAD_TIMEOUT_MS = '10'
    delete process.env.OBJECT_STORAGE_TYPE
    delete process.env.MINIO_HISTORY_ENDPOINT
    delete process.env.PATENT_D_IMPORT_ROOT
  })

  it('routes only historical keys to the independent MinIO instance', async () => {
    process.env.MINIO_ENDPOINT = 'http://localhost:9000'
    process.env.MINIO_HISTORY_ENDPOINT = 'http://localhost:9002'
    const { minioEndpointForKey } = await import('../oss-client')
    expect(minioEndpointForKey('patents/history/batch/CN1/image.png')).toBe('http://localhost:9002')
    expect(minioEndpointForKey('patents/CN-PA-TXTS-10-A-20250207/119403808/说明书-图1A.png')).toBe('http://localhost:9002')
    expect(minioEndpointForKey('patents/CN-PA-TXTS-10-A-20250207/119403808/HDA0001.JPG')).toBe('http://localhost:9000')
    expect(minioEndpointForKey('patents/CN-PA-TXTS/batch/image.png')).toBe('http://localhost:9000')
    delete process.env.MINIO_HISTORY_ENDPOINT
    expect(minioEndpointForKey('patents/history/batch/CN1/image.png')).toBe('http://localhost:9000')
  })

  it('checks whether a patent image exists', async () => {
    ossMock.head.mockResolvedValue({ status: 200 })

    const { patentImageExists } = await import('../oss-client')
    await expect(patentImageExists('key.jpg')).resolves.toBe(true)
  })
  it('D盘导入继续加前缀，附图修复明确使用原路径',async()=>{
    vi.stubEnv('PATENT_D_IMPORT_ROOT','D:/import')
    try {
      ossMock.head.mockResolvedValue({status:200})
      ossMock.put.mockResolvedValue({})
      const {storageObjectKey,patentImageExists,putPatentImage}=await import('../oss-client')
      const key='patents/batch/1234567/FT_1.JPG'
      expect(storageObjectKey(key)).toBe(`d-import/${key}`)
      expect(storageObjectKey(key,{originalPath:true})).toBe(key)
      await patentImageExists(key,{originalPath:true})
      expect(ossMock.head.mock.lastCall?.[0]).toBe(key)
      await putPatentImage(key,Buffer.from('new'),'image/jpeg',{originalPath:true})
      expect(ossMock.put.mock.lastCall?.[0]).toBe(key)
      await patentImageExists(key)
      expect(ossMock.head.mock.lastCall?.[0]).toBe(`d-import/${key}`)
    } finally {vi.unstubAllEnvs()}
  })

  it('returns false when OSS reports a missing image', async () => {
    const error = new Error('missing') as Error & { status: number }
    error.status = 404
    ossMock.head.mockRejectedValue(error)

    const { patentImageExists } = await import('../oss-client')
    await expect(patentImageExists('key.jpg')).resolves.toBe(false)
  })

  it('远程实例、多盘及版本桶不允许直接清理',async()=>{
    const {localRepairDrive}=await import('../oss-client')
    const {Readable}=await import('node:stream')
    const key='patents/CN-PA-TXTS-10-B-20240830/118423454/FT_1.JPG'
    const info=(roots:string[])=>Readable.from([JSON.stringify({deploymentID:'mock',servers:[{drives:roots.map(endpoint=>({endpoint}))}]})])
    vi.stubEnv('OBJECT_STORAGE_TYPE','minio')
    vi.stubEnv('MINIO_ENDPOINT','http://remote.invalid:9000')
    vi.stubEnv('MINIO_ACCESS_KEY','test')
    vi.stubEnv('MINIO_SECRET_KEY','test')
    vi.stubEnv('MINIO_BUCKET_NAME','bucket')
    try {
      await expect(localRepairDrive(key)).rejects.toThrow('本机')
      expect(minioMock.makeRequestAsync).not.toHaveBeenCalled()
      vi.stubEnv('MINIO_ENDPOINT','http://localhost:9000')
      minioMock.makeRequestAsync.mockResolvedValueOnce(info(['/disk1','/disk2'])).mockResolvedValueOnce(info(['/disk1']))
      await expect(localRepairDrive(key)).rejects.toThrow('单盘')
      minioMock.getBucketVersioning.mockResolvedValueOnce({Status:'Enabled'})
      await expect(localRepairDrive(key)).rejects.toThrow('版本控制')
    } finally {vi.unstubAllEnvs()}
  })

  it('bounds a stalled MinIO object check and aborts the request', async () => {
    process.env.OBJECT_STORAGE_TYPE = 'minio'
    process.env.MINIO_ENDPOINT = 'http://localhost:9000'
    process.env.MINIO_ACCESS_KEY = 'test'
    process.env.MINIO_SECRET_KEY = 'test'
    process.env.MINIO_BUCKET_NAME = 'bucket'
    const destroy = vi.fn()
    minioMock.setRequestOptions.mockImplementationOnce(({agent}) => {agent.destroy=destroy})
    minioMock.statObject.mockImplementation(() => new Promise(() => {}))
    vi.useFakeTimers()
    try {
      const { patentImageExists } = await import('../oss-client')
      const result = patentImageExists('key.jpg')
      const assertion = expect(result).rejects.toThrow('对象存储检查超时')
      await vi.advanceTimersByTimeAsync(15000)
      await assertion
      expect(destroy).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it('times out slow patent image uploads', async () => {
    ossMock.put.mockImplementation(() => new Promise(() => {}))

    const { putPatentImage } = await import('../oss-client')
    await expect(
      putPatentImage('key.jpg', Buffer.from('image'), 'image/jpeg'),
    ).rejects.toThrow('OSS 图片上传超时: key.jpg')
  })
})
