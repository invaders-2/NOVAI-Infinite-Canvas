(() => {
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
