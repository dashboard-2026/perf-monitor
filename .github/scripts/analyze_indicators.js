/**
 * HUG 성과지표 외부환경 분석 스크립트 (GitHub Actions에서 주 1회 자동 실행)
 * 결과는 Supabase env_analysis 테이블에 저장됨
 *
 * v3 개선사항 (Google Custom Search → 네이버 뉴스 검색으로 전환):
 *  - Google Programmable Search Engine이 2026년 1월부로 무료 전체웹검색을 중단하여
 *    네이버 뉴스 검색 API로 교체 (한국어 부동산·금융 뉴스에 더 적합, 무료 일 25,000회)
 *  - 키워드별 개별 검색(상위 4개) 후 병합·중복제거 → 더 정확한 뉴스 확보
 *  - 지난주 분석 결과를 프롬프트에 포함 → 전주 대비 변화 추이(trend) 반영
 *  - 지표당 뉴스 최대 8건으로 확대
 *
 * v4 개선사항 ('26.12 — 요금 절감 + 1차 자료 보강):
 *  - 검색 조사는 지표별(18회)이 아니라 주제별(8개 묶음)로 1회만 실행하고 결과를 공유
 *  - 새 정책 보도자료가 없는 주제는 지난 조사 결과를 재사용 (최소 2주에 1회는 새로 조사)
 *  - 최종 정리는 저가 모델 사용, '생각' 수준 최소화, 실행 로그에 토큰·예상요금 표시
 *  - 정부 보도자료(정책브리핑: 국토부·금융위·재경부), 아파트 전월세 거래량(실거래가)을 분석 근거로 추가
 *  - '26.11 기관장 지표 개편(P-01·P-03 상품 추가) 반영
 *
 * (v3 기준) 예상 API 사용량(주 1회 실행 기준): 네이버 뉴스 약 72회(한도 25,000/일),
 *   Gemini 18~36회(1회 실패 시 재시도 포함, 한도 1500/일)
 */

const GEMINI_API_KEY     = process.env.GEMINI_API_KEY;
const NAVER_CLIENT_ID    = process.env.NAVER_CLIENT_ID;
const NAVER_CLIENT_SECRET= process.env.NAVER_CLIENT_SECRET;
const SUPABASE_URL       = process.env.SUPABASE_URL;
const SUPABASE_KEY       = process.env.SUPABASE_KEY;

// 지표당 키워드는 전체 검색 (각 키워드마다 date+sim 2회 호출)
const TEST_MODE = false; // 테스트 시 true (앞 3개 지표만 실행), 운영 시 false로 변경
const MAX_NEWS_PER_INDICATOR     = 8; // 최종 병합 후 남길 뉴스 개수

// ── 분석 대상 18개 지표 + 검색 키워드 (중요도순으로 나열, 앞 3개가 개별 검색됨) ──
const INDICATORS = [
  { ws:'ceo', code:'P-01', name:'주택사업금융보증 실적',
    keywords:['부동산 PF 보증', '주택 공급대책', '정비사업 활성화', '건설공사비 지수'],
    desc:'주택사업금융보증 공급액(억원). 구성상품은 PF·임대리츠PF·후분양대출·기금건설자금대출·임대주택매입자금보증(8·13 부동산대책 PF보증 공급목표 연계)과 정비사업자금대출·리모델링자금보증. 건설경기·PF시장·주택공급 정책이 활발할수록 실적 증가. 많을수록 좋음.' },
  { ws:'ceo', code:'P-02', name:'공공지원임대주택 지원 실적',
    keywords:['공공지원 민간임대', '임대주택 공급대책', '민간임대주택 활성화', '임대리츠'],
    desc:'공공지원 민간임대주택 보증 지원 실적(호). 임대주택 공급 정책·착공이 늘수록 실적 증가. 많을수록 좋음.' },
  { ws:'ceo', code:'P-03', name:'서민 주거안정 보증실적',
    keywords:['전세보증금 반환보증', '전세사기 대책', '전월세 거래량', '전세임대주택'],
    desc:'서민 주거안정 보증 공급액(억원). 구성상품은 전세자금대출특약·전세보증금반환·주택임차자금·개인 및 법인 임대보증금보증과 전세임대주택 전세보증금반환보증(신규). 전세거래·전세수요·관련 정책이 많을수록 실적 증가. 많을수록 좋음.' },
  { ws:'ceo', code:'P-04', name:'전세보증 이행기한 준수도',
    keywords:['전세가격지수', '전세사기 피해 결정', '대위변제', '역전세'],
    desc:'전세보증 사고 발생 시 이행기한 준수율(%). 현재 높은 수준에서 안정적으로 유지되고 있는 지표로, 통상적인 여건에서는 준수도가 잘 유지됨. 전세사고·대위변제가 급격히 늘어나는 경우에 한해 하락 압력이 발생할 수 있음. 높을수록 좋음.' },
  { ws:'ceo', code:'P-05-1', name:'재무건전성 관리지수 (부채비율)',
    keywords:['보증사고', '대위변제 규모', '공사채 발행', '부동산 경기'],
    desc:'기관 부채비율(%). 보증사고·대위변제가 늘면 부채비율 상승. 낮을수록 좋음.' },
  { ws:'ceo', code:'P-05-2', name:'재무건전성 관리지수 (구상채권 회수율)',
    keywords:['경매 낙찰가율', '경매 낙찰률', '부동산 경매 물량', '구상채권 매각'],
    desc:'구상채권(대위변제 후 회수 대상) 회수율(%). 경매 낙찰가율·낙찰률이 높고 경매시장이 활발할수록 회수 유리. 높을수록 좋음.' },
  { ws:'ceo', code:'P-09', name:'도시계정 기금예산 집행률',
    keywords:['가로주택정비사업', '소규모주택정비', '도시재생 뉴딜', '노후계획도시 정비'],
    desc:'도시계정(소규모 정비사업 융자 등) 기금예산 집행률(%). 가로주택·소규모정비·도시재생 사업이 활발할수록 융자 집행 증가. 높을수록 좋음.' },

  { ws:'inst', code:'1-1', name:'주거안정 지원 강화',
    keywords:['전세보증금 반환보증', '전세사기 대책', '전월세 거래량', '임차인 보호'],
    desc:'주거안정 관련 보증 지원 실적(억원). 전세거래·전세수요·관련 정책이 많을수록 실적 증가. 많을수록 좋음.' },
  { ws:'inst', code:'1-2', name:'주택공급 지원 강화',
    keywords:['건설공사비 지수', '주택 착공', '분양 물량', '인허가 실적'],
    desc:'주택공급 관련 보증 지원 실적(억원). 주택 착공·분양·인허가가 활발할수록 실적 증가. 많을수록 좋음.' },
  { ws:'inst', code:'2-1', name:'보증사고율',
    keywords:['미분양', '건설사 부도', '입주율', '분양시장'],
    desc:'보증사고율(%). 미분양·건설사 부도·입주 지연이 늘면 사고율 상승. 낮을수록 좋음.' },
  { ws:'inst', code:'2-2', name:'전세임대보증 부채비율',
    keywords:['전세가격지수', '전세가율', '역전세', '임대차 시장'],
    desc:'전세임대보증 부채비율(%). 전세가 하락·역전세가 심해지면 부채비율 상승. 낮을수록 좋음.' },
  { ws:'inst', code:'3-3', name:'전세보증 이행도',
    keywords:['전세가격지수', '전세사기 피해 결정', '대위변제', '역전세'],
    desc:'전세보증 이행도(%, 사고 대비 원활한 이행). 현재 안정적으로 잘 관리되고 있는 지표로, 통상적인 여건에서는 이행도가 양호하게 유지됨. 전세사기·대위변제가 급격히 늘어나는 경우에 한해 부담이 커질 수 있음. 낮을수록(사고 적을수록) 좋음.' },
  { ws:'inst', code:'4-1', name:'기업보증 회수율',
    keywords:['건설사 법정관리', '기업 회생', 'PF 부실 사업장', '채권 매각'],
    desc:'기업보증 구상채권 회수율(%). 건설사 법정관리·기업회생이 늘면 회수 어려움. 높을수록 좋음.' },
  { ws:'inst', code:'4-2', name:'개인보증 회수율',
    keywords:['경매 낙찰가율', '경매 낙찰률', '주택 경매 물량', '개인회생'],
    desc:'개인보증 구상채권 회수율(%). 경매 낙찰가율·낙찰률이 높을수록 회수 유리, 개인회생 증가 시 불리. 높을수록 좋음.' },
  { ws:'inst', code:'5', name:'든든전세주택 공급',
    keywords:['전월세 거래량', '경매 유입 물량', '공공 매입임대', '빈집 매입'],
    desc:'든든전세주택(경매주택 매입 후 공공전세) 공급 세대수. 경매 물량·매입임대 여건이 좋을수록 공급 증가. 많을수록 좋음.' },
  { ws:'inst', code:'6', name:'임대주택 공급 활성화',
    keywords:['임대주택 공급대책', '임대리츠', '공공임대 착공', '주택도시기금 출자'],
    desc:'임대주택 공급 활성화 실적(세대). 임대주택 공급 정책·임대리츠·공공임대 착공이 활발할수록 실적 증가. 많을수록 좋음.' },
  { ws:'inst', code:'7', name:'주택구입·전세자금 대출지원',
    keywords:['정책모기지 한도', '가계대출 총량규제', '전세자금대출 규제', '주택도시기금 대출 한도'],
    desc:'주택구입·전세자금 대출지원 실적(세대). 정책모기지·기금 대출 한도가 확대되고 관련 규제가 완화될수록 지원 증가. 정책대출은 DSR 규제 적용 대상이 아니며 정부 고시 별도 금리체계를 적용받음. 많을수록 좋음.' },
  { ws:'inst', code:'8-1', name:'도시재생 활성화 지원실적',
    keywords:['도시재생 뉴딜리츠', '도시재생 씨앗융자', '노후산업단지재생', '소규모정비사업'],
    desc:'도시재생(뉴딜리츠·씨앗융자 등) 지원 실적(백만원). 도시재생 사업·융자가 활발할수록 실적 증가. 많을수록 좋음.' },
];

// ── 모델 설정 ───────────────────────────────────────────────────
// 앞에서부터 시도하고, 실패(모델 종료·과부하 등)하면 다음 모델로 자동 전환
// price: 100만 토큰당 달러 [입력, 출력] — 로그의 예상요금 계산용 ('27.1.1 이후 단가)
const SEARCH_MODELS = [
  { id:'gemini-3.8-flash',      thinking:'low',     price:[1.50, 7.50] },
  { id:'gemini-3.5-flash-lite', thinking:'minimal', price:[0.30, 2.50] },
];
const JSON_MODELS = [
  { id:'gemini-3.1-flash-lite', thinking:'minimal', price:[0.25, 1.50] }, // '27.5월 이후 종료 예정 → 아래 모델로 자동 전환
  { id:'gemini-3.5-flash-lite', thinking:'minimal', price:[0.30, 2.50] },
];
const KRW_PER_USD = 1450; // 예상요금 환산용(참고값)

// ── 검색 조사 주제 묶음 ─────────────────────────────────────────
// press: 정부 보도자료 제목·본문에 이 단어가 있으면 "정책 변화 있음"으로 보고 새로 검색
const RESEARCH_MAX_AGE_DAYS = 13; // 마지막 조사 후 이 기간이 지나면 무조건 새로 검색
const TOPICS = [
  { id:'jeonse', title:'전월세 시장과 임차인 보호(전세보증금 반환보증, 전세사기 대책, 전월세 거래량, 전세임대)', members:['ceo:P-03','inst:1-1'],
    press:['전세','전월세','임차인','임대차','보증금'] },
  { id:'accident', title:'전세보증 사고·대위변제, 전세가격·전세가율·역전세 동향', members:['ceo:P-04','ceo:P-05-1','inst:2-2','inst:3-3'],
    press:['전세사기','보증사고','대위변제','전세가율','전세가격','역전세'] },
  { id:'supply', title:'부동산 PF·주택공급 대책·착공·분양·인허가·공사비 동향', members:['ceo:P-01','inst:1-2'],
    press:['PF','프로젝트파이낸싱','주택공급','주택 공급','공급대책','착공','인허가','공사비'] },
  { id:'rental', title:'공공지원 민간임대·임대리츠·공공임대 공급 정책과 실적', members:['ceo:P-02','inst:6'],
    press:['민간임대','공공임대','임대주택','임대리츠','리츠'] },
  { id:'auction', title:'주택 경매 낙찰가율·낙찰률·물량, 구상채권 회수, 매입임대 여건', members:['ceo:P-05-2','inst:4-2','inst:5'],
    press:['경매','매입임대','든든전세','공매'] },
  { id:'urban', title:'도시재생·가로주택 등 소규모정비·노후계획도시·노후산단 정책', members:['ceo:P-09','inst:8-1'],
    press:['도시재생','소규모','가로주택','노후계획도시','산업단지','정비사업'] },
  { id:'builder', title:'미분양·건설사 부도 및 법정관리·입주율·PF 부실 사업장 동향', members:['inst:2-1','inst:4-1'],
    press:['미분양','부도','법정관리','건설사','건설업','입주'] },
  { id:'loan', title:'주택 정책대출·기금대출 한도, 가계대출 관리, 전세자금대출 규제', members:['inst:7'],
    press:['디딤돌','버팀목','정책대출','기금대출','주택도시기금','신생아 특례','가계대출'] },
];
const topicOf = (ws, code) => TOPICS.find(t => t.members.includes(`${ws}:${code}`));

// ── 사용량 카운터 (실행 로그용) ──────────────────────────────────
let searchCallCount = 0;
let geminiCallCount = 0;
let costUsd = 0;
const tokenUse = {}; // 모델별 { calls, in, out, think }

function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

// 키워드 1개로 검색 (num=4)
// 네이버 검색 결과의 <b> 태그 등 HTML 마크업 제거
function stripHtml(s){
  return (s||'').replace(/<[^>]*>/g,'').replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
}

// 네이버 뉴스 1개 쿼리 호출 (정렬방식 지정)
async function naverNewsQuery(keyword, sort){
  searchCallCount++;
  const url = `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(keyword)}&display=5&sort=${sort}`;
  const res = await fetch(url, {
    headers: {
      'X-Naver-Client-Id': NAVER_CLIENT_ID,
      'X-Naver-Client-Secret': NAVER_CLIENT_SECRET,
    }
  });
  if(!res.ok) throw new Error('Naver Search: '+await res.text());
  const data = await res.json();
  if(!data.items) return [];
  const oneMonthAgo = Date.now() - 30*24*60*60*1000;
  return data.items
    .filter(i => new Date(i.pubDate).getTime() >= oneMonthAgo)
    .map(i=>({ title:stripHtml(i.title), snippet:stripHtml(i.description), link:i.originallink||i.link, date:new Date(i.pubDate), keyword }));
}

// 키워드 1개를 최신순(date) + 관련도순(sim) 두 번 검색해 병합 (최근 1개월 이내)
const newsCache = {}; // 같은 키워드는 한 번만 검색
async function searchNewsForKeyword(keyword){
  if (newsCache[keyword]) return newsCache[keyword];
  const [byDate, bySim] = await Promise.all([
    naverNewsQuery(keyword, 'date'),
    naverNewsQuery(keyword, 'sim'),
  ]);
  // 최신순 우선으로 병합하되 링크 중복 제거
  const merged = [];
  const seen = new Set();
  for (const it of [...byDate, ...bySim]) {
    if (!seen.has(it.link)) { seen.add(it.link); merged.push(it); }
  }
  newsCache[keyword] = merged;
  return merged;
}

// ── 정부 보도자료 수집 (국토부·금융위·재경부) ─────────────────────────
// 정책브리핑 RSS는 2026-07-01 종료, 국토부 사이트는 자동 접속을 막음
// → 정책브리핑 보도자료 목록을 부처·기간으로 조회. 막히면 네이버 검색 중 정부 사이트 원문만 선별
const PRESS_LIST_URL = 'https://www.korea.kr/briefing/pressReleaseList.do';
const PRESS_DEPTS = { A00006:'국토교통부', C00003:'금융위원회', A00041:'재정경제부' };
const PRESS_SKIP = /동정|\[인사\]|채용|시상|수상|포상|공모전|피싱/; // 정책 변화가 아닌 글
function xmlText(block, tag){
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  if (!m) return '';
  const raw = m[1].replace(/<!\[CDATA\[|\]\]>/g, '');
  return stripHtml(stripHtml(raw)).replace(/&nbsp;|&#160;/g,' ').replace(/&#39;|&apos;/g,"'").replace(/\s+/g,' ').trim();
}
// 목록 HTML → { items, total, broken }. 항목은 있는데 제목·날짜를 못 읽으면 broken (사이트 개편 감지용)
function parsePressList(html){
  const items = []; let broken = 0;
  for (const m of html.matchAll(/<a[^>]+href="[^"]*pressReleaseView\.do\?newsId=(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) {
    const title = xmlText(m[2],'strong').replace(/&middot;/g,'·');
    const src = m[2].match(/<span class="source">\s*<span>(\d{4})[.-](\d{2})[.-](\d{2})\.?<\/span>\s*<span>([^<]*)<\/span>/);
    if (!src) { broken++; continue; }
    if (!title) continue;
    const lead = stripHtml((m[2].match(/<span class="lead">([\s\S]*?)<\/span>/) || [])[1] || '').replace(/&middot;/g,'·').replace(/\s+/g,' ').trim();
    items.push({ title, dept: src[4].trim(), date: new Date(`${src[1]}-${src[2]}-${src[3]}T00:00:00+09:00`),
      link: `https://www.korea.kr/briefing/pressReleaseView.do?newsId=${m[1]}`,
      snippet: /보도자료 내용입니다/.test(lead) ? '' : lead.slice(0,300) });
  }
  const total = html.match(/총\s*<strong>([\d,]+)/);
  return { items, total: total ? Number(total[1].replace(/,/g,'')) : null, broken };
}
async function fetchPress(){
  const since = Date.now() - 14*24*60*60*1000; // 최근 2주
  const ymd = t => new Date(t + 9*60*60*1000).toISOString().slice(0,10);
  try {
    const byLink = new Map(); let total = null;
    for (let page = 1; page <= 20; page++) { // 한 쪽 20건
      const res = await fetch(PRESS_LIST_URL, { method:'POST',
        headers:{ 'User-Agent':'Mozilla/5.0 (compatible; hug-perf-monitor)' },
        body: new URLSearchParams({ repCodeType:'정부부처', repCode:Object.keys(PRESS_DEPTS).join(','), startDate:ymd(since), endDate:ymd(Date.now()), pageIndex:String(page) }),
        signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error('HTTP '+res.status);
      const r = parsePressList(await res.text());
      if (r.total === null || r.broken) throw new Error('목록 형식이 바뀐 것으로 보임');
      total = r.total;
      const before = byLink.size;
      for (const it of r.items) byLink.set(it.link, it);
      if (byLink.size >= total || byLink.size === before) break;
      await sleep(1000);
    }
    const all = [...byLink.values()];
    if (all.length < total) console.log(`   (보도자료 ${total}건 중 ${all.length}건만 읽음)`);
    if (total > 0 && all.length === 0) throw new Error('목록 형식이 바뀐 것으로 보임');
    // 기간·부처 조건이 무시된 응답이 와도 엉뚱한 글이 섞이지 않게 한 번 더 거름
    const depts = Object.values(PRESS_DEPTS);
    const recent = all.filter(i => depts.includes(i.dept) && i.date.getTime() >= since - 24*60*60*1000 && !PRESS_SKIP.test(i.title));
    if (recent.length === 0) throw new Error(`최근 2주 해당 부처 자료 0건 (목록 ${all.length}건)`);
    const count = depts.map(d => `${d} ${recent.filter(i => i.dept === d).length}`).join(', ');
    console.log(`정부 보도자료: ${recent.length}건 (최근 2주, 정책브리핑 — ${count})`);
    return recent;
  } catch(e) { console.log(`   (정책브리핑 보도자료 수집 실패: ${e.message.slice(0,80)} → 네이버 검색으로 대체)`); }
  try {
    const seen = new Set(), out = [];
    for (const q of ['국토교통부 보도자료 주택', '국토교통부 전세 대책', '국토교통부 주택공급']) {
      for (const n of await searchNewsForKeyword(q)) {
        if (/(korea\.kr|molit\.go\.kr)/.test(n.link) && n.date && n.date.getTime() >= since && !seen.has(n.link)) { seen.add(n.link); out.push(n); }
      }
      await sleep(300);
    }
    if (out.length) { console.log(`정부 보도자료: ${out.length}건 (네이버 검색 경유)`); return out; }
  } catch(e) {}
  console.log('정부 보도자료: 수집 못함 → 이번 주는 모든 주제를 새로 검색');
  return null;
}
function pressForTopic(press, topic){
  if (!press) return [];
  return press.filter(p => topic.press.some(k => `${p.title} ${p.snippet}`.includes(k)))
    .sort((a,b) => b.date - a.date);
}

// 상위 N개 키워드를 개별 검색 후 링크 기준 중복제거하여 병합
async function searchNewsMulti(keywords){
  const targets = keywords; // 지정된 키워드 전체를 검색
  const merged = [];
  const seenLinks = new Set();
  for (const kw of targets) {
    try {
      const items = await searchNewsForKeyword(kw);
      for (const it of items) {
        if (!seenLinks.has(it.link)) {
          seenLinks.add(it.link);
          merged.push(it);
        }
      }
    } catch(e) {
      console.log(`   (검색 실패: "${kw}" - ${e.message.slice(0,300)})`);
    }
    await sleep(300);
  }
  return merged.slice(0, MAX_NEWS_PER_INDICATOR);
}

// 지난주 분석 결과 조회 (있으면 변화 비교용으로 사용)
async function fetchPreviousAnalysis(ws, code){
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/env_analysis?id=eq.${ws}:env:${code}&select=payload`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    if(!res.ok) return null;
    const rows = await res.json();
    if(!rows[0]?.payload) return null;
    return JSON.parse(rows[0].payload);
  } catch(e){ return null; }
}

// Supabase 범용 조회 (perf_meta / perf_data)
async function sbGet(table, id){
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}&select=payload`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    if(!res.ok) return null;
    const rows = await res.json();
    const p = rows[0]?.payload;
    if(p === null || p === undefined) return null;
    // payload가 이미 객체/배열이면 그대로, 문자열이면 파싱
    return typeof p === 'string' ? JSON.parse(p) : p;
  } catch(e){ return null; }
}

// 지표별 실적 컨텍스트 로딩 (달성률·작년실적%). 실적 수치는 로그에 절대 남기지 않음.
// 반환: { 'ceo:P-01': { achRate, lastYearRate, lastYearOwnRate, budgetGrowthPct }, ... }
// 달성률 계산 (앱 calcAchievement와 동일: 상향=실적/목표, 하향=목표/실적)
function calcAch(actual, target, direction){
  if (actual === null || actual === undefined || actual === '' || target === null || target === undefined) return null;
  const a = parseFloat(actual), t = parseFloat(target);
  if (isNaN(a) || isNaN(t)) return null;
  if (direction === 'down') {
    if (t === 0) return a === 0 ? 100 : 0;
    if (a === 0) return 200;
    return Math.round((t / a) * 1000) / 10;
  }
  if (t === 0) return a === 0 ? 100 : null;
  return Math.round((a / t) * 1000) / 10;
}

async function loadPerfContext(){
  const ctx = {};
  const year = parseInt(RUN_DATE.slice(0,4), 10);
  for (const ws of ['ceo','inst']) {
    const indicators = await sbGet('perf_meta', `${ws}:meta:indicators`);
    let data = await sbGet('perf_data', `${ws}:data:${year}`);
    // 연초에 올해 실적이 아직 없으면 작년 실적을 근거로 사용
    const hasActual = d => !!d && Object.values(d).some(r => r && r.actual && Object.values(r.actual).some(v => v !== null && v !== undefined && v !== ''));
    let prevYear = false;
    if (!hasActual(data)) {
      const last = await sbGet('perf_data', `${ws}:data:${year-1}`);
      if (hasActual(last)) { data = last; prevYear = true; console.log(`   [진단] ${ws}: ${year}년 실적이 아직 없어 ${year-1}년 실적 사용`); }
    }
    // 진단: 데이터 로딩 상태 (수치 없이 존재 여부·개수만)
    console.log(`   [진단] ${ws}: 지표정보 ${Array.isArray(indicators) ? indicators.length+'개' : '없음('+typeof indicators+')'}, 실적데이터 ${data ? '있음('+Object.keys(data).length+'코드)' : '없음'}`);
    if (!indicators) continue;
    let cntActual = 0, cntLastYear = 0;
    for (const ind of indicators) {
      const entry = {};
      try {
        const annualTarget = ind.annualTarget ?? ind.target ?? null;
        const rec = data?.[ind.code];
        // 실적은 actual[월] 객체 → 가장 최근 입력된 월의 누적 실적 사용
        let actual = null;
        if (rec?.actual && typeof rec.actual === 'object') {
          for (let m = 12; m >= 1; m--) {
            const v = rec.actual[m] ?? rec.actual[String(m)];
            if (v !== null && v !== undefined && v !== '') { actual = parseFloat(v); break; }
          }
        }
        if (actual !== null && annualTarget) {
          entry.achRate = calcAch(actual, annualTarget, ind.direction); // 상향/하향 반영
          if (prevYear) entry.achYear = year - 1;
          cntActual++;
        }
        const hasLastYearActual = ind.lastYearActual !== null && ind.lastYearActual !== undefined;
        const hasLastYearTarget = ind.lastYearTarget !== null && ind.lastYearTarget !== undefined;
        if (hasLastYearActual) cntLastYear++;
        // 예산 증가율 계산 기준: 금액 지표는 annualTarget, %지표는 별도 입력한 currentYearBudget 사용
        const currentBudget = ind.currentYearBudget ?? annualTarget;
        if (hasLastYearActual && hasLastYearTarget) {
          // 작년 예산 규모까지 있으면: 작년 실제 집행률 + 올해 예산 증가율을 정확히 계산
          entry.lastYearOwnRate = calcAch(ind.lastYearActual, ind.lastYearTarget, ind.direction);
          if (currentBudget) {
            entry.budgetGrowthPct = Math.round(((currentBudget - ind.lastYearTarget) / ind.lastYearTarget) * 1000) / 10;
          }
        } else if (hasLastYearActual && annualTarget) {
          // 작년 예산 정보 없으면: 올해 목표 대비로만 근사 (규모 변화는 반영 못함)
          entry.lastYearRate = calcAch(ind.lastYearActual, annualTarget, ind.direction);
        }
      } catch(e){}
      if (entry.achRate !== undefined || entry.lastYearRate !== undefined || entry.lastYearOwnRate !== undefined) {
        ctx[`${ws}:${ind.code}`] = entry;
      }
    }
    console.log(`   [진단] ${ws}: 올해실적 잡힌 지표 ${cntActual}개, 작년실적 입력된 지표 ${cntLastYear}개`);
  }
  return ctx;
}

// 시장지표 로딩 (금리·가격지수 최신값 + 추세)
async function loadMarketContext(){
  const ids = ['base_rate','cd_rate','mortgage_rate','jeonse_loan','sale_index','jeonse_index','housing_permit','housing_start','housing_complete','unsold_housing','rent_volume_kr'];
  const out = {};
  for (const id of ids) {
    const p = await sbGet('market_stats', `market:${id}`);
    if (p) out[id] = p;
  }
  return out;
}

// Gemini 공통 호출: 모델 목록을 순서대로 시도, 토큰 사용량·예상요금 누적
async function callGemini(models, prompt, { search=false, json=false, maxOutputTokens=4000 } = {}){
  let lastErr;
  for (const m of models) {
    try {
      const body = {
        contents:[{ parts:[{ text:prompt }] }],
        generationConfig:{ temperature:0.3, maxOutputTokens, thinkingConfig:{ thinkingLevel:m.thinking } },
      };
      if (search) body.tools = [{ google_search:{} }];
      if (json) body.generationConfig.responseMimeType = 'application/json';
      geminiCallCount++;
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m.id}:generateContent`,{
        method:'POST', headers:{ 'Content-Type':'application/json', 'x-goog-api-key':GEMINI_API_KEY }, body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error(`Gemini ${m.id} HTTP ${res.status}: ${(await res.text()).slice(0,200)}`);
      const data = await res.json();
      const u = data.usageMetadata || {};
      const tIn = u.promptTokenCount || 0, tOut = u.candidatesTokenCount || 0, tThink = u.thoughtsTokenCount || 0;
      const t = tokenUse[m.id] = tokenUse[m.id] || { calls:0, in:0, out:0, think:0 };
      t.calls++; t.in += tIn; t.out += tOut; t.think += tThink;
      costUsd += (tIn*m.price[0] + (tOut+tThink)*m.price[1]) / 1e6;
      const cand = data.candidates?.[0];
      const text = (cand?.content?.parts || []).filter(p => !p.thought).map(p => p.text).filter(Boolean).join('\n').trim();
      if (!text) throw new Error(`Gemini ${m.id} 빈 응답 (finishReason: ${cand?.finishReason || '알수없음'})`);
      if (cand?.finishReason === 'MAX_TOKENS') console.log(`   (주의: ${m.id} 응답이 길이 제한으로 잘림)`);
      return text;
    } catch(e) {
      lastErr = e;
      if (m !== models[models.length-1]) console.log(`   (${e.message.slice(0,120)} → 다음 모델로 전환)`);
    }
  }
  throw lastErr;
}

function parseJson(text){
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('JSON 파싱 실패 - 원문(앞 300자): ' + text.slice(0,300));
  const o = JSON.parse(m[0]);
  if (!o.summary || !Array.isArray(o.factors)) throw new Error('JSON 형식 불완전(summary/factors 없음)');
  return o;
}

// [1단계] 주제별 검색 조사 — 새 보도자료가 있거나 마지막 조사가 오래된 주제만 새로 검색
async function runResearch(press){
  const out = {};
  let searched = 0, reused = 0;
  for (const topic of TOPICS) {
    const key = `sys:env:_research_${topic.id}`;
    const prev = await sbGet('env_analysis', key);
    const related = pressForTopic(press, topic);
    const prevAt = prev?.researchedAt ? new Date(prev.researchedAt).getTime() : 0;
    const fresh = prevAt && prev.text && (Date.now() - prevAt) < RESEARCH_MAX_AGE_DAYS*24*60*60*1000;
    // 날짜만 있는 보도자료(시각 00:00)를 놓치지 않도록 하루 여유를 두고, 이미 반영한 자료는 링크로 제외
    const known = new Set(prev?.pressLinks || []);
    const hasNew = related.some(p => p.date.getTime() > prevAt - 24*60*60*1000 && !known.has(p.link));
    if (press && fresh && !hasNew) {
      out[topic.id] = prev; reused++;
      console.log(`[조사] ${topic.id}: 새 정책자료 없음 → ${kstDate(prevAt)} 조사 결과 재사용`);
      continue;
    }
    const pressText = related.slice(0,5).map(p => `- (${kstDate(p.date)}) ${p.dept ? '['+p.dept+'] ' : ''}${p.title}${p.snippet ? ': '+p.snippet.slice(0,150) : ''}`).join('\n') || '(최근 2주 관련 보도자료 없음)';
    const names = topic.members.map(k => INDICATORS.find(i => `${i.ws}:${i.code}` === k)?.name).filter(Boolean).join(', ');
    const prompt = `당신은 주택금융 공공기관의 성과관리 애널리스트입니다. 오늘은 ${RUN_DATE}입니다. 아래 주제의 최근 1~2개월간 정책·시장 동향을 Google 검색으로 조사해 핵심 사실을 8~10줄로 정리하세요.

## 조사 주제
${topic.title}
(활용 지표: ${names})

## 정부 부처 최근 보도자료 (공식 1차 자료 — 우선 반영하고, 제목만 있는 자료는 검색으로 내용을 확인)
${pressText}

## 조사 지침
- 정부 정책 발표·제도 변경과 관련 통계 수치(전월/전년 대비)를 우선 조사하세요.
- 활용 지표의 실적에 영향을 줄 수 있는 요인을 인과관계 중심으로 파악하세요.
- 확인되지 않은 추측은 배제하고, 검색으로 확인된 사실만 시점과 함께 정리하세요.
- 각 줄은 간결한 사실 문장으로 작성하세요 (출처 URL은 생략).`;
    try {
      const text = await callGemini(SEARCH_MODELS, prompt, { search:true, maxOutputTokens:4000 });
      const rec = { topic:topic.id, text, researchedAt:new Date().toISOString(), pressLinks:related.map(p => p.link) };
      out[topic.id] = rec; searched++;
      console.log(`[조사] ${topic.id}: 새로 검색 ✅ (관련 보도자료 ${related.length}건)`);
      try { await upsertEnv(key, rec); } catch(e) { console.log(`   (조사 결과 저장 실패: ${e.message.slice(0,100)})`); }
    } catch(e) {
      console.log(`[조사] ${topic.id}: 검색 실패 — ${e.message.slice(0,150)}`);
      if (prev?.text) out[topic.id] = prev; // 실패 시 지난 조사 결과로 대체
    }
    await sleep(1000);
  }
  console.log(`검색 조사: 새로 검색 ${searched}개, 재사용 ${reused}개 주제\n`);
  return out;
}

// 지표별 관련 시장지표 매칭 (해당 지표 분석에 근거로 넣을 것들)
const MARKET_RELEVANCE = {
  'P-01': ['cd_rate','housing_permit','housing_start','housing_complete'], 'P-02': ['jeonse_loan','mortgage_rate'],
  'P-03': ['rent_volume_kr','jeonse_index','jeonse_loan'], 'P-04': ['jeonse_index'],
  'P-05-2': [], 'P-09': ['cd_rate'],
  '1-1': ['rent_volume_kr','jeonse_index','jeonse_loan'], '1-2': ['sale_index','cd_rate','housing_permit','housing_start','housing_complete'],
  '2-1': ['sale_index','mortgage_rate','unsold_housing'], '2-2': ['jeonse_index'],
  '3-3': ['jeonse_index'], '4-1': ['cd_rate','housing_start','housing_complete'], '4-2': [],
  '5': ['jeonse_index','sale_index','unsold_housing'], '6': ['mortgage_rate'],
  '7': ['mortgage_rate','jeonse_loan','base_rate'], '8-1': ['cd_rate'],
};
const MARKET_NAMES = {
  base_rate:'기준금리', cd_rate:'CD금리(91일)',
  mortgage_rate:'주택담보대출금리', jeonse_loan:'전세자금대출금리',
  sale_index:'매매가격지수', jeonse_index:'전세가격지수',
  housing_permit:'주택건설 인허가실적(누계)', housing_start:'주택건설 착공실적(누계)', housing_complete:'주택건설 준공실적(누계)', unsold_housing:'미분양현황',
  rent_volume_kr:'아파트 전월세 거래량(전국)',
};

function buildMarketText(code, marketCtx){
  const ids = MARKET_RELEVANCE[code] || [];
  const lines = [];
  for (const id of ids) {
    const m = marketCtx[id];
    if (!m) continue;
    if (m.source === 'kosis' || m.source === 'molit') {
      // KOSIS: 누계는 전년동기比, 시점값은 전월/전년比
      const val = (m.value != null ? m.value.toLocaleString('ko-KR') : '-') + (m.unit || '');
      let line = `- ${MARKET_NAMES[id]}: 최신 ${val} (${m.asOf})`;
      if (m.kind === 'cumulative' && m.yoyPct !== null && m.yoyPct !== undefined) {
        line += `, 전년동기比 ${m.yoyPct>0?'+':''}${m.yoyPct}%`;
      } else if (m.momPct !== null && m.momPct !== undefined) {
        line += `, 전월比 ${m.momPct>0?'+':''}${m.momPct}%`;
        if (m.yoyPct !== null && m.yoyPct !== undefined) line += `, 전년比 ${m.yoyPct>0?'+':''}${m.yoyPct}%`;
      }
      lines.push(line);
      continue;
    }
    let line = `- ${MARKET_NAMES[id]}: 최신 ${m.value}${m.source==='ecos'?'%':''} (${m.asOf})`;
    if (m.source === 'ecos' && m.change !== null && m.change !== undefined) line += `, ${m.prevLabel} ${m.change>0?'+':''}${m.change}%p`;
    if (m.source === 'reb' && m.momPct !== null && m.momPct !== undefined) line += `, 전월비 ${m.momPct>0?'+':''}${m.momPct}%, 전년비 ${m.yoyPct>0?'+':''}${m.yoyPct}%`;
    lines.push(line);
  }
  return lines.length ? lines.join('\n') : '(직접 연관된 시장지표 없음)';
}

function buildPerfText(perf){
  if (!perf) return '(실적 데이터 없음)';
  const parts = [];
  if (perf.achRate !== undefined) parts.push(perf.achYear ? `작년(${perf.achYear}년) 최근 입력 기준 달성률 약 ${perf.achRate}% (올해 실적은 아직 미입력)` : `올해 현재 달성률 약 ${perf.achRate}% (연간목표 대비 누적)`);
  if (perf.lastYearOwnRate !== undefined) {
    parts.push(`작년 실제 집행률(자체 예산 대비) 약 ${perf.lastYearOwnRate}%`);
    if (perf.budgetGrowthPct !== undefined) {
      const dir = perf.budgetGrowthPct > 0 ? '증가' : perf.budgetGrowthPct < 0 ? '감소' : '동일';
      parts.push(`올해 예산 규모는 작년 대비 약 ${Math.abs(perf.budgetGrowthPct)}% ${dir}`);
    }
  } else if (perf.lastYearRate !== undefined) {
    parts.push(`작년 실적은 올해 목표의 약 ${perf.lastYearRate}% 수준 (작년 예산 규모 정보 없어 참고용)`);
  }
  return parts.length ? parts.join(' / ') : '(실적 데이터 없음)';
}

async function analyzeWithGemini(name, desc, newsItems, previous, code, marketCtx, perfCtx, research, pressItems){
  const newsText = newsItems.length
    ? newsItems.map((n,i)=>`[${i+1}] ${n.title}\n${n.snippet}`).join('\n\n')
    : '최근 1개월간 네이버에서 관련 뉴스를 찾지 못함.';

  const prevText = previous?.analysis
    ? `\n## 지난주 분석 결과\n요약: ${previous.analysis.summary}\n전망: ${previous.analysis.outlook || '(없음)'}\n`
    : '\n## 지난주 분석 결과\n(이전 분석 없음 — 이번이 첫 분석)\n';

  const marketText = buildMarketText(code, marketCtx);
  const perfText = buildPerfText(perfCtx);

  // [1단계] 주제별 조사 결과(runResearch)를 근거로 사용
  const findingsText = research?.text
    ? `\n## 심층 조사 결과 (Google 검색 기반, ${kstDate(research.researchedAt)} 조사)\n${research.text}\n`
    : '';
  const pressText = pressItems.length
    ? `\n## 정부 부처 보도자료 (공식 1차 자료 — 기사와 다르면 이 내용을 우선, 제목만 있으면 제목 이상의 내용을 추측하지 말 것)\n${pressItems.map(p=>`- (${kstDate(p.date)}) ${p.dept ? '['+p.dept+'] ' : ''}${p.title}${p.snippet ? ': '+p.snippet.slice(0,150) : ''}`).join('\n')}\n`
    : '';

  // [2단계] 종합하여 JSON 정리 (그라운딩 없이)
  const prompt = `당신은 공공기관 성과관리를 지원하는 애널리스트입니다. 아래 정보를 종합해, 성과담당자가 보고서에 바로 인용할 수 있는 사실 중심의 분석을 작성하세요.

## 분석 대상 지표
- 지표명: "${name}"
- 지표 설명: ${desc || '(설명 없음)'}

## 최근 뉴스 (네이버)
${newsText}
${pressText}${findingsText}
## 실제 시장지표 (한국은행·부동산원·통계청·국토부 확정 수치)
${marketText}

## 우리 기관 실적 현황 (전망 판단 근거)
${perfText}
${prevText}
## 분석 지침
1. [무관 정보 제외] 이 지표와 직접 관련 없는 내용은 무시하고, 관련 있는 것만 근거로 삼으세요.
2. [방향성 판단] 지표 설명의 "높을수록/낮을수록 좋음"을 기준으로 impact를 판정하세요. 지표 실적에 유리하면 positive, 불리하면 negative, 중립이면 neutral.
3. [수치 우선] 위 시장지표의 실제 수치와 뉴스의 수치를 우선 활용하세요. 수치를 지어내지 마세요.
4. [실적 연계 전망 — 중요] 'outlook'에는 위 '실적 현황'과 외부여건을 연계해 전망하세요. 예: 작년 실제 집행률이 95%였는데 올해 예산이 30% 증가했다면, 절대 집행 부담이 커진 점을 고려해 전망하세요("예산 규모 확대로 집행 부담 증가하나, 작년 집행률 고려 시 무난할 전망" 등). 예산 증가율 정보가 없으면 단순히 목표 대비 작년 수준과 현재 여건만 비교하세요. 달성률 수치를 outlook에 직접 언급해도 됩니다.
5. [변화 추이] 지난주 분석이 있으면 달라진 점을 trend에 반영, 없으면 direction을 "new"로.
6. [문체 — 반드시 준수] 공공기관 보고서 문체(개조식 "~함", "~임", "~됨" 체)로만 작성. "~습니다/~한다/~해요" 금지. "지속적인 모니터링 필요", "귀추가 주목됨" 같은 공허한 표현 금지.
7. [분량 엄수] summary는 2문장·120자 이내, factors description 각 40자 이내, outlook 1~2문장·70자 이내, trend.description 40자 이내.

## 출력 형식
반드시 아래 JSON 형식으로만 응답하세요. 다른 텍스트·마크다운은 절대 포함하지 마세요. 문자열 안 큰따옴표는 \\" 로 이스케이프하세요.
{
  "summary": "2문장, 120자 이내, 보고서체(~함/~임). 외부환경 핵심을 수치와 함께 요약",
  "factors": [
    { "name": "요인명(10자 이내)", "impact": "positive|negative|neutral", "description": "40자 이내, 보고서체" }
  ],
  "outlook": "실적 현황과 외부여건을 연계한 전망, 70자 이내, 보고서체",
  "trend": { "direction": "improving|worsening|stable|new", "description": "지난주 대비 달라진 점, 40자 이내, 보고서체" }
}
factors는 2~4개로 작성하세요.`;

  // 최대 2회 시도
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return parseJson(await callGemini(JSON_MODELS, prompt, { json:true, maxOutputTokens:3000 }));
    } catch(e) {
      lastErr = e;
      if (attempt < 2) {
        console.log(`   (Gemini JSON 정리 1차 실패, 재시도... ${e.message.slice(0,80)})`);
        await sleep(1000);
      }
    }
  }
  throw lastErr;
}

// env_analysis 범용 upsert (id 지정)
async function upsertEnv(id, payloadObj){
  const res = await fetch(`${SUPABASE_URL}/rest/v1/env_analysis`,{
    method:'POST',
    headers:{'Content-Type':'application/json','apikey':SUPABASE_KEY,'Authorization':`Bearer ${SUPABASE_KEY}`,'Prefer':'resolution=merge-duplicates'},
    body: JSON.stringify({ id, payload: JSON.stringify(payloadObj) })
  });
  if(!res.ok) throw new Error('Supabase: '+await res.text());
}

// ── 주간 스냅샷(누적 보관) ─────────────────────────────────────
// 최신본 키(ws:env:code)는 그대로 덮어쓰고, 같은 내용을 날짜 키(ws:env:code@YYYY-MM-DD)로도 저장해 이력 누적
// 스냅샷 날짜 목록은 sys:env:_snapshots 에 배열로 보관 (앱의 기간 선택에 사용)
const SNAP_INDEX_KEY = 'sys:env:_snapshots';
function kstDate(d){ return new Date(new Date(d).getTime() + 9*3600*1000).toISOString().slice(0,10); }
const RUN_DATE = kstDate(Date.now());
const snapDates = new Set();

async function saveToSupabase(ws, code, analysis, news){
  const payload = { analysis, news, analyzedAt: new Date().toISOString() };
  await upsertEnv(`${ws}:env:${code}`, payload);              // 최신본(기존과 동일)
  await upsertEnv(`${ws}:env:${code}@${RUN_DATE}`, payload);  // 이번 주 스냅샷
  snapDates.add(RUN_DATE);
}

// 지난주 결과를 덮어쓰기 전에 스냅샷으로 보존 (스냅샷 도입 이전 데이터 1회분 소급 보관용)
async function backupPrevious(ws, code, previous){
  if (!previous?.analyzedAt) return;
  const d = kstDate(previous.analyzedAt);
  if (d === RUN_DATE) return;
  try {
    await upsertEnv(`${ws}:env:${code}@${d}`, previous);
    snapDates.add(d);
  } catch(e){ console.log(`   (이전 결과 보존 실패: ${e.message.slice(0,100)})`); }
}

async function updateSnapshotIndex(){
  if (snapDates.size === 0) return;
  const existing = await sbGet('env_analysis', SNAP_INDEX_KEY);
  const all = new Set(Array.isArray(existing) ? existing : []);
  snapDates.forEach(d => all.add(d));
  const list = [...all].sort();
  await upsertEnv(SNAP_INDEX_KEY, list);
  console.log(`스냅샷 날짜 목록 갱신 — 총 ${list.length}회분 (${list[0]} ~ ${list[list.length-1]})`);
}

(async ()=>{
  console.log(`\n🔍 외부환경 분석 시작 — ${new Date().toLocaleString('ko-KR')}`);
  console.log(`대상: ${INDICATORS.length}개 지표 (네이버 뉴스 + Gemini 검색 + 시장·실적 근거 종합)\n`);

  // 시장지표·실적 컨텍스트 로딩 (실적 수치는 로그에 출력하지 않음)
  const marketCtx = await loadMarketContext();
  const perfCtx = await loadPerfContext();
  console.log(`시장지표 ${Object.keys(marketCtx).length}종, 실적 컨텍스트 ${Object.keys(perfCtx).length}개 지표 로딩 완료\n`);

  // 진단 모드: 실적·시장 로딩 상태만 확인하고 Gemini 호출 없이 종료 (과금 0)
  if (process.env.DIAGNOSE === '1') {
    console.log('🔍 진단 모드 — Gemini 호출 없이 종료합니다.');
    console.log(`   실적 컨텍스트 키 목록: ${Object.keys(perfCtx).join(', ') || '(없음)'}`);
    console.log(`   시장 컨텍스트 키 목록: ${Object.keys(marketCtx).join(', ') || '(없음)'}`);
    return;
  }

  const press = await fetchPress();
  const research = await runResearch(press);

  const targets = TEST_MODE ? INDICATORS.slice(0, 3) : INDICATORS;
  console.log(TEST_MODE ? '🧪 테스트 모드: 앞 3개 지표만 실행\n' : '');
  let ok=0, fail=0;
  for(const ind of targets){
    try{
      process.stdout.write(`[${ind.code}] ${ind.name}...`);
      const news = await searchNewsMulti(ind.keywords);
      const previous = await fetchPreviousAnalysis(ind.ws, ind.code);
      await backupPrevious(ind.ws, ind.code, previous);
      await sleep(300);
      const topic = topicOf(ind.ws, ind.code);
      const pressItems = topic ? pressForTopic(press, topic).slice(0,3) : [];
      const analysis = await analyzeWithGemini(ind.name, ind.desc, news, previous, ind.code, marketCtx, perfCtx[`${ind.ws}:${ind.code}`], topic && research[topic.id], pressItems);
      await sleep(1000);
      // 화면의 '참고 뉴스' 맨 앞에 보도자료를 함께 표시
      const refs = [...pressItems.map(p => ({ title:`[${p.dept || '정부'} 보도자료] ${p.title}`, snippet:p.snippet, link:p.link })), ...news.filter(n => !pressItems.some(p => p.link === n.link))];
      await saveToSupabase(ind.ws, ind.code, analysis, refs);
      console.log(` ✅ (뉴스 ${news.length}건, 보도자료 ${pressItems.length}건${previous?', 전주비교 O':', 첫분석'})`);
      ok++;
    }catch(e){
      console.log(` ❌ ${e.message.slice(0,600)}`);
      fail++;
    }
    await sleep(500);
  }
  try { await updateSnapshotIndex(); } catch(e){ console.log(`스냅샷 목록 갱신 실패: ${e.message.slice(0,200)}`); }
  console.log(`\n완료 — 성공 ${ok}, 실패 ${fail}`);
  console.log(`API 사용량 — 네이버 뉴스 검색: ${searchCallCount}회(한도 25,000/일), Gemini: ${geminiCallCount}회(한도 1500/일)`);
  for (const [id,t] of Object.entries(tokenUse)) console.log(`   ${id}: ${t.calls}회, 입력 ${t.in.toLocaleString()} / 출력 ${t.out.toLocaleString()} / 생각 ${t.think.toLocaleString()} 토큰`);
  console.log(`💰 이번 실행 예상요금: 약 ${Math.round(costUsd*KRW_PER_USD).toLocaleString()}원 ($${costUsd.toFixed(3)}, 환율 ${KRW_PER_USD}원 가정)`);
  if(fail>0 && ok===0) process.exit(1);
})();
