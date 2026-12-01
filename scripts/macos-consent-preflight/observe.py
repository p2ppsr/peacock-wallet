import json, pathlib, subprocess,sys,time
control,initial,active,*mode=sys.argv[1:]
def load(p): return json.loads(pathlib.Path(p).read_text())
def snapshot(): return json.loads(subprocess.check_output([control]))
def key(r):return r['pid'],r['id']
before={key(x) for x in load(initial)}
first=[r for r in load(active) if key(r) not in before]
print('New security windows when wallet was open:',json.dumps(first),flush=True)
if mode and mode[0]=='cancel':
    targets=[r for r in first if r['axWindow'] and r['cancel']]
    if len(targets)==1:
        t=targets[0];subprocess.run([control,'cancel',str(t['pid']),str(t['id'])],check=True)
        print('Pressed only Cancel on the new native authorization dialog.',flush=True)
        sys.exit(0)
    print('One uniquely attributable accessible Cancel control was unavailable.',flush=True);sys.exit(77)
# Prefer an AX-identified dialog; when the OS hides secure AX details, record window identity
# and conservatively distinguish a still-visible, normal-sized layer from inactive surfaces.
firstids={key(r) for r in first if r['axWindow'] or (r['width']>=260 and r['height']>=100 and r['width']<=900 and r['height']<=900 and r['alpha']>0)}
if not firstids and mode == ["pending"]:
    print("No original visible authorization dialog could be attributed to the pending request.",flush=True);sys.exit(2)
previous=None;start=time.monotonic()
for i in range(90):
    now=snapshot()
    survivors=[r for r in now if key(r) in firstids]
    if survivors!=previous:
        print('After ordinary Quit, elapsed=%.1fs original windows:'%(time.monotonic()-start),json.dumps(survivors),flush=True);previous=survivors
    if not survivors:
        print('Original authorization windows closed; other system surfaces:',json.dumps(now),flush=True);sys.exit(0)
    time.sleep(.4)
print('Original visible window(s) still present after %.1fs.'%(time.monotonic()-start),flush=True);sys.exit(1)
