import numpy as np, subprocess, wave
FS=48000; ppm=47.3; D=7200
marks=np.arange(10,D,600.)
x=np.zeros(D*FS,np.int16)
n=np.arange(240); tone=(12000*np.hanning(240)*np.sin(2*np.pi*3000*n/FS)).astype(np.int16)
for m in marks: i=int(m*FS); x[i:i+240]=tone
def save(f,a):
    w=wave.open(f,'wb');w.setnchannels(1);w.setsampwidth(2);w.setframerate(FS);w.writeframes(a.tobytes());w.close()
def load(f):
    w=wave.open(f); return np.frombuffer(w.readframes(w.getnframes()),np.int16)
save('in.wav',x); r=1+ppm*1e-6
def chk(name,y):
    e=[]
    for m in marks:
        T=m*r; a=int((T-.4)*FS); seg=y[a:a+int(.8*FS)].astype(float)
        c=np.correlate(seg,tone.astype(float),'valid'); e.append((a+np.abs(c).argmax())/FS*1000-T*1000)
    print(name,'error ms at start %.2f, worst %.2f'%(e[0],max(np.abs(e))))
run=lambda af,o:subprocess.run(['ffmpeg','-v','error','-y','-i','in.wav','-af',af,'-ar','48000','-c:a','pcm_s16le',o],check=True)
chk('uncorrected',x)
run(f'asetrate={FS/r:.4f},aresample=48000','o1.wav'); chk('ffmpeg asetrate',load('o1.wav'))
run(f'atempo={1/r:.9f}','o2.wav'); chk('ffmpeg atempo',load('o2.wav'))
N=int(len(x)*r); y=np.empty(N,np.int16); B=1<<22
for s in range(0,N,B):
    k=np.arange(s,min(N,s+B))/r; i=np.clip(k.astype(np.int64),1,len(x)-3); f=k-i
    a,b,c,d=[x[i+j].astype(float) for j in(-1,0,1,2)]
    v=b+.5*f*(c-a+f*(2*a-5*b+4*c-d+f*(3*(b-c)+d-a))); y[s:s+len(k)]=np.clip(v,-32768,32767)
chk('sample-map resampler',y)
