import numpy as np
from scipy.signal import chirp, fftconvolve, butter, sosfilt
FS=48000; rng=np.random.default_rng(7)
t=np.arange(int(.5*FS))/FS
CH=chirp(t,1000,.5,8000)*np.hanning(len(t))
def clap():
    n=int(.03*FS); return rng.standard_normal(n)*np.exp(-np.arange(n)/(0.004*FS))
def drift_ms(T,ppm,wob):  # phone audio clock error (ms) : linear + slow thermal wobble
    return ppm*T/1000 + wob*(1-np.exp(-T/1500.))
def rir(rt=.35):
    n=int(rt*FS); r=rng.standard_normal(n)*np.exp(-6.9*np.arange(n)/n)*.12; r[0]=1; return r
def detect(sig,tmpl):
    c=np.abs(fftconvolve(sig,tmpl[::-1],'valid')); k=int(c.argmax())
    # earliest strong arrival: first sample >=60% of peak within 30ms before
    w=c[max(0,k-1440):k+1]; first=np.argmax(w>=.6*c.max()); k=max(0,k-1440)+first
    seg=c[k:k+48]; k+=int(seg.argmax())
    exc=c.copy(); exc[max(0,k-4800):k+4800]=0
    return k/FS*1000, c[k]/max(exc.max(),1e-9)
def event(off_ms,sig,snr):
    L=int(4*FS); x=np.zeros(L+len(sig)+FS); s=fftconvolve(sig,rir()); i=int((1000+off_ms)*FS/1000); 
    s=s[:len(x)-i]; x[i:i+len(s)]+=s
    p=np.sqrt(np.mean(sig**2)); n=np.cumsum(rng.standard_normal(len(x))); n=sosfilt(butter(2,100,'hp',fs=FS,output='sos'),n); n/=n.std()
    return x+n*p*10**(-snr/20)
def run(kind,snr,times,fit):
    res=[];conf=[]
    for trial in range(12):
        ppm=rng.uniform(-60,60); wob=rng.uniform(-8,8); meas=[]
        for T in times:
            tm=CH if kind=='chirp' else clap()
            a=event(0,tm,snr); b=event(drift_ms(T,ppm,wob)%200,tm if kind=='chirp' else tm,snr)
            if kind=='chirp': ka,ca=detect(a,CH); kb,cb=detect(b,CH); d=kb-ka; conf.append(min(ca,cb))
            else:
                c=np.abs(fftconvolve(b,a[::-1])); d=(c.argmax()-(len(a)-1))/FS*1000
            meas.append(d)
        true=np.array([drift_ms(T,ppm,wob)%200 for T in times]); meas=np.array(meas)
        # unwrap to continuous
        cont=np.array([drift_ms(T,ppm,wob) for T in times]); m=cont+(meas-true)
        if fit=='ends': pred=np.interp(times,[times[0],times[-1]],[m[0],m[-1]])
        else:
            pred=np.array([np.interp(times[j],np.delete(times,j),np.delete(m,j)) if 0<j<len(times)-1 else m[j] for j in range(len(times))])
        res+=list(np.abs(pred-cont)[1:-1])
    return np.median(res),np.max(res),(np.min(conf) if conf else None)
T15=np.arange(0,7201,900.); T5=np.arange(0,7201,300.)
print('raw drift over 2h at 20/50 ppm (ms):',20*7.2,50*7.2)
for snr in (20,5,-5,-15):
    for k in('chirp','clap'):
        print(k,'SNR',snr,'dB | ends-only med/max ms %.2f %.2f'%run(k,snr,T15,'ends')[:2],'| 15min piecewise held-out %.2f %.2f'%run(k,snr,T15,'pw')[:2],'| 5min %.2f %.2f'%run(k,snr,T5,'pw')[:2])
# network clock estimate: asymmetric wifi jitter, min-RTT filter
for name,scale in(('good wifi',3),('busy wifi',15)):
    e1=[];e2=[]
    for _ in range(400):
        up=1+rng.exponential(scale,40); dn=1+rng.exponential(scale,40); err=(up-dn)/2
        e1.append(abs(err[0])); e2.append(abs(err[np.argmin(up+dn)]))
    print(name,'single ping p95 %.1f ms | best-of-40 p95 %.2f ms'%(np.percentile(e1,95),np.percentile(e2,95)))
# video: single flash vs 60Hz visual timecode
E1=[];E2=[]
for _ in range(2000):
    F=1000/30; R=1000/60; pa,pb=rng.uniform(0,F,2); t0=rng.uniform(1000,2000)
    fa=np.ceil((t0-pa)/F)*F+pa; fb=np.ceil((t0-pb)/F)*F+pb; E1.append(abs(fa-fb))
    fr=np.arange(300)*F; ca=np.floor((fr+pa)/(R*1.0003)); cb=np.floor((fr+pb)/(R*1.0003))
    # offset estimate from fit of counter vs pts for each camera
    ea=np.mean(fr+pa-ca*R*1.0003); eb=np.mean(fr+pb-cb*R*1.0003); E2.append(abs(ea-eb))
print('video single flash error p95/max ms %.1f %.1f'%(np.percentile(E1,95),max(E1)),'| running visual timecode %.1f %.1f'%(np.percentile(E2,95),max(E2)))
for d in (3,7): print('acoustic delay for',d,'m difference: %.1f ms'%(d/343*1000))
