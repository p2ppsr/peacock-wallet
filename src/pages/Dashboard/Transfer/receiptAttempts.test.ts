import { describe, it, expect } from 'vitest'
import { readReceiptAttempts, rememberReceiptAttempt, forgetReceiptAttempt } from './receiptAttempts'
const owner = '02'+'11'.repeat(32), sender='03'+'22'.repeat(32), output='ab'.repeat(32)+'.1'
function fixture() {
  const values = new Map<string,string>()
  return { getItem:(key:string)=>values.get(key)??null, setItem:(key:string,value:string)=>{values.set(key,value)},removeItem:(key:string)=>{values.delete(key)}, key:(index:number)=>[...values.keys()][index]??null, get length(){return values.size} }
}
describe('receipt attempts retained across a view restart',()=>{
  it('scopes every unresolved outpoint to its original owner and chain',()=>{
    const store=fixture(),row={version:1 as const,sender,output,amount:25}
    rememberReceiptAttempt(store,owner,'ttn',row)
    expect(readReceiptAttempts(store,owner,'ttn')).toEqual([row])
    expect(readReceiptAttempts(store,sender,'ttn')).toEqual([])
    expect(readReceiptAttempts(store,owner,'main')).toEqual([])
    expect(()=>rememberReceiptAttempt(store,owner,'ttn',row)).toThrow(/original receipt/)
    const other={...row,output:'cd'.repeat(32)+'.0'}
    rememberReceiptAttempt(store,owner,'ttn',other)
    forgetReceiptAttempt(store,owner,'ttn',output)
    expect(readReceiptAttempts(store,owner,'ttn')).toEqual([other])
  })
  it('rejects unavailable or corrupted journal data before another mutation',()=>{
    const store=fixture(),row={version:1 as const,sender,output,amount:25}
    expect(()=>rememberReceiptAttempt({...store,setItem(){throw Error('Full')}},owner,'ttn',row)).toThrow(/No import was started/)
    expect(()=>rememberReceiptAttempt({...store,setItem(){}},owner,'ttn',row)).toThrow(/No import was started/)
    rememberReceiptAttempt(store,owner,'ttn',row)
    store.setItem(store.key(0)!,JSON.stringify({...row,amount:0}))
    expect(()=>readReceiptAttempts(store,owner,'ttn')).toThrow(/saved receipt/)
  })
})
