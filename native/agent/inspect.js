(() => {
 const visible = element => {
   const r = element.getBoundingClientRect()
   return r.width >= 4 && r.height >= 4 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
 }
 const elements = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=button],[onclick]'))
   .filter(visible).slice(0,60).map((el,i) => {
     const rect = el.getBoundingClientRect()
     return {index:i+1,tag:el.localName,role:el.getAttribute("role")||"",text:(el.innerText || el.getAttribute("aria-label") || el.placeholder || "").slice(0,120),
       x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)}
   })
 const textExcerpt = (document.body?.innerText || "").replace(/\s+/g," ").trim().slice(0,3200)
 const gate = document.querySelector('input[type=password],iframe[src*="captcha"],iframe[src*="turnstile"]') || /보안문자|captcha|verify you are human/i.test(textExcerpt)
 return {url:location.href,title:document.title,textExcerpt,elements,
  loading:document.readyState==="loading"||Array.from(document.querySelectorAll('[aria-busy="true"]')).some(visible),
  humanGateDetected:gate ? "로그인 또는 보안 확인이 필요합니다. 직접 조작해 주세요." : undefined}
})()
