// 协同取数协议。超时单位为毫秒，盘中服务端等待时间单位为秒。
export const timeout = { ordinary:15000, memory:20000, query:30000, diagnose:240000,
  history:30000, media:45000, min:1000, max:360000 };
export const liveWait = { min:15, max:120, default:60, singleExtra:45, allExtra:40, allMinMs:180000 };
export const liveModules = ['sycm','orders','refunds','oplog','punish','items','promo',
  'amm_overview','amm_plan','amm_area','amm_balance'];
// 仅提交业务条件，身份和连接由服务端决定。
export const diagnosisFields = ['scope','shops','layer','deep_items','items','item_query','cohort',
  'start','end','compare_split','before_start','before_end','after_start','after_end','compare_days',
  'top','profit_month','query_limit'];
export const liveFields = ['shop','module','item','match','status','max_pages','source','date',
  'start_date','end_date','granularity','campaign','scene','sections','only_spent','min_bid',
  'punish_id','tab','sku','kind','timeout_sec'];
export const limits = { shop:64, days:90, memory:100, query:500 };
export const imageExtensions = new Map([['image/jpeg','.jpg'],['image/png','.png'],
  ['image/webp','.webp'],['image/gif','.gif'],['image/avif','.avif']]);
