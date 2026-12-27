(() => {
  // Keep working direct links in HTML while the live catalog refreshes.
  if(location.protocol!=='file:') fetch('/downloads.json',{cache:'no-store'})
    .then(r=>r.ok?r.json():null).then(catalog=>{
      for(const link of document.querySelectorAll('[data-installer]')){
        const item=catalog?.[link.dataset.installer];
        if(!/^\d+\.\d+\.\d+$/.test(item?.version) || !(item.size>0) ||
           !/^[a-f0-9]{64}$/.test(item.sha256)) continue;
        link.href=link.href.replace(/\d+\.\d+\.\d+/, item.version);
        link.title='v'+item.version+' · '+Math.round(item.size/1048576)+' MiB';
      }
    }).catch(()=>{});
  document.querySelectorAll('[data-contact],[data-doc]').forEach(button=>{
    button.onclick=()=>document.getElementById(button.dataset.doc||'contact').showModal();
  });
  document.querySelectorAll('dialog[id]').forEach(panel=>{
    panel.querySelector('.close').onclick=()=>panel.close();
  });
  document.querySelector('[data-copy]').onclick=async()=>{
    const status=document.querySelector('.copy-result');
    try{
      await navigator.clipboard.writeText('support@shotpad.cn');
      status.textContent='已复制邮箱';
    }catch{ status.textContent='support@shotpad.cn'; }
  };
})();
