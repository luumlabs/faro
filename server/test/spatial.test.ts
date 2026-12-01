import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readBoard, readDeck } from '../src/tools/visual-schema.ts'
const series = [{name:'Sample',points:[{x:1,y:2,z:3,label:'A'},{x:-1,y:4,z:0,label:'B'}]}]

test('3D charts retain signed coordinates and work in a board and slide', () => {
  for (const type of ['scatter3d','bar3d','line3d']) {
    const chart = {type,title:'Spatial',series,xLabel:'X',yLabel:'Y',zLabel:'Z'}
    const board = readBoard({charts:[chart]})
    assert.ok(board.value,JSON.stringify(board.issues))
    assert.deepEqual((board.value!.charts[0] as any).series,series)
    const deck = readDeck({title:'Example',slides:[{layout:'chart',title:'Spatial',chart}]})
    assert.ok(deck.value,JSON.stringify(deck.issues))
  }
})
test('3D rejects absent/nonfinite coordinates, empty series and excessive geometry', () => {
  for (const points of [[{x:1,y:2}], [{x:1,y:2,z:Infinity}], [{x:1,y:2,z:1e15}], []]) assert.equal(readBoard({charts:[{type:'scatter3d',series:[{name:'A',points}]}]}).value,undefined)
  assert.equal(readBoard({charts:[{type:'bar3d',series:[{name:'A',points:Array(121).fill({x:1,y:2,z:3})}]}]}).value,undefined)
  assert.equal(readBoard({charts:[{type:'scatter3d',series:[{name:'A',points:Array(601).fill({x:1,y:2,z:3})}]}]}).value,undefined)
  assert.equal(readBoard({charts:[{type:'line3d',series:[{name:'A',points:[{x:1,y:2,z:3}]}]}]}).value,undefined)
})
