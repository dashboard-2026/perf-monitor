/**
 * 시장 통계(금리·가격지수) 수집 스크립트
 * 한국은행 ECOS + 한국부동산원 R-ONE API를 호출해 최신 수치를 가져와
 * Supabase market_stats 테이블에 저장한다.
 * GitHub Actions에서 analyze_indicators.js와 함께 주 1회 자동 실행됨.
 */

const ECOS_KEY  = process.env.ECOS_API_KEY;
const REB_KEY    = process.env.REB_API_KEY;
const KOSIS_KEY  = process.env.KOSIS_API_KEY;
const DATA_GO_KR_KEY = process.env.DATA_GO_KR_KEY; // 공공데이터포털(국토부 실거래가) — 없으면 이 항목만 건너뜀
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

// ── 수집 대상 정의 ────────────────────────────────────────────
// 한국은행(ECOS): 통계표코드 + 항목코드, 일/월 데이터
const ECOS_STATS = [
  { id:'base_rate',    name:'한국은행 기준금리',      statCode:'722Y001', itemCode:'0101000',    period:'D', unit:'%' },
  { id:'cd_rate',       name:'CD금리(91일)',           statCode:'817Y002', itemCode:'010502000',  period:'D', unit:'%' },
  { id:'mortgage_rate', name:'주택담보대출 금리',      statCode:'121Y006', itemCode:'BECBLA0302', period:'M', unit:'%' },
  { id:'jeonse_loan',   name:'전세자금대출 금리',      statCode:'121Y006', itemCode:'BECBLA03041',period:'M', unit:'%' },
];

// 한국부동산원(R-ONE): 통계표ID + 항목코드 + 지역코드(전국), 월별 지수
const REB_STATS = [
  { id:'sale_index',   name:'매매가격지수(전국)', statblId:'A_2024_00016', itemCode:'100001', regionCode:'500001' },
  { id:'jeonse_index', name:'전세가격지수(전국)', statblId:'A_2024_00019', itemCode:'100001', regionCode:'500001' },
];

// 통계청(KOSIS): 통계표마다 "전국" 위치·누계여부가 달라 config로 정의
// filter: 응답 행 중 전국·총계를 고르는 조건 (KOSIS 필드명:값)
// type: 'cumulative'(연초누계 → 전년동기比) | 'snapshot'(시점 재고량 → 전월/전년比)
// objL: 분류코드를 직접 지정(없으면 전체 조회) / monthlyToCum: 월별 수치만 주는 표를 연초누계로 환산
const KOSIS_STATS = [
  {
    id: 'housing_permit',
    name: '주택건설 인허가실적(누계)',
    orgId: '116', tblId: 'DT_MLTM_1946', itmId: '13103871089T1',
    prdCnt: 24,                                  // 전년동기 비교 위해 24개월
    filter: { C3_NM: '전국', C1_NM: '총 계', C2_NM: '총 계' },
    type: 'cumulative', unit: '호',
  },
  {
    id: 'housing_start',
    name: '주택건설 착공실적(누계)',
    orgId: '116', tblId: 'DT_MLTM_5386', itmId: '13103766971T1',
    objL: ['13102766971A.0001', '13102766971B.0001', 'ALL'], // 부문 총계 · 총계 · 지역 전체
    prdCnt: 26,                                  // 13개월 누계 계산에 최대 전전년 1월분까지 필요
    filter: { C3_NM: '전국' },
    monthlyToCum: true, type: 'cumulative', unit: '호',
  },
  {
    id: 'housing_complete',
    name: '주택건설 준공실적(누계)',
    orgId: '116', tblId: 'DT_MLTM_5372', itmId: '13103766972T1',
    objL: ['13102766972A.0001', '13102766972B.0001', 'ALL'],
    prdCnt: 26,
    filter: { C3_NM: '전국' },
    monthlyToCum: true, type: 'cumulative', unit: '호',
  },
  {
    id: 'unsold_housing',
    name: '미분양현황',
    orgId: '116', tblId: 'DT_MLTM_2080', itmId: '13103792722T1',
    prdCnt: 13,
    filter: { C1_NM: '전국', C2_NM: '총합', C3_NM: '총합' },
    type: 'snapshot', unit: '호',
  },
];

function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }
function yyyymmdd(d){ return d.toISOString().slice(0,10).replace(/-/g,''); }
function yyyymm(d){ return d.toISOString().slice(0,7).replace('-',''); }

// ── 한국은행 ECOS 조회 ───────────────────────────────────────
// 최근 13개월치 데이터를 가져와 최신값 + 비교값 + 그래프용 시계열을 계산
async function fetchEcosStat(stat){
  const end = new Date();
  const start = new Date();
  let startStr, endStr;
  if (stat.period === 'D') {
    start.setMonth(start.getMonth() - 13);
    startStr = yyyymmdd(start); endStr = yyyymmdd(end);
  } else {
    start.setMonth(start.getMonth() - 13);
    startStr = yyyymm(start); endStr = yyyymm(end);
  }

  // 일별 데이터는 100건(약 3~4개월)로는 부족하므로 넉넉히 요청
  const rowCount = stat.period === 'D' ? 500 : 20;
  const url = `https://ecos.bok.or.kr/api/StatisticSearch/${ECOS_KEY}/json/kr/1/${rowCount}/${stat.statCode}/${stat.period}/${startStr}/${endStr}/${stat.itemCode}`;
  const res = await fetch(url);
  if(!res.ok) throw new Error(`ECOS HTTP ${res.status}`);
  const data = await res.json();

  if (data.RESULT) throw new Error(`ECOS: ${data.RESULT.MESSAGE || data.RESULT.CODE}`);
  const rows = data.StatisticSearch?.row;
  if (!rows || rows.length === 0) throw new Error('ECOS: 데이터 없음');

  // TIME 기준 오름차순 정렬 후 최신값 추출
  rows.sort((a,b) => a.TIME.localeCompare(b.TIME));
  const latest = rows[rows.length - 1];
  const latestValue = parseFloat(latest.DATA_VALUE);

  // 비교 기준값 찾기: 일별이면 "1주 전과 가장 가까운 값", 월별이면 "1개월 전", "1년 전"
  function findClosest(targetDate) {
    let best = null, bestDiff = Infinity;
    for (const r of rows) {
      const rDate = stat.period === 'D'
        ? new Date(`${r.TIME.slice(0,4)}-${r.TIME.slice(4,6)}-${r.TIME.slice(6,8)}`)
        : new Date(`${r.TIME.slice(0,4)}-${r.TIME.slice(4,6)}-01`);
      const diff = Math.abs(rDate - targetDate);
      if (diff < bestDiff) { bestDiff = diff; best = r; }
    }
    return best ? parseFloat(best.DATA_VALUE) : null;
  }

  const latestDate = stat.period === 'D'
    ? new Date(`${latest.TIME.slice(0,4)}-${latest.TIME.slice(4,6)}-${latest.TIME.slice(6,8)}`)
    : new Date(`${latest.TIME.slice(0,4)}-${latest.TIME.slice(4,6)}-01`);

  let prevValue = null, prevLabel = '';
  if (stat.period === 'D') {
    const weekAgo = new Date(latestDate); weekAgo.setDate(weekAgo.getDate() - 7);
    prevValue = findClosest(weekAgo);
    prevLabel = '전주 대비';
  } else {
    const monthAgo = new Date(latestDate); monthAgo.setMonth(monthAgo.getMonth() - 1);
    prevValue = findClosest(monthAgo);
    prevLabel = '전월 대비';
  }

  // 그래프용 시계열: 일별이면 월말값으로 압축, 월별이면 그대로 → 최근 12포인트
  function buildSeries() {
    let points;
    if (stat.period === 'D') {
      // 월별 마지막 값만 추출
      const byMonth = {};
      for (const r of rows) {
        const ym = r.TIME.slice(0,6);
        byMonth[ym] = parseFloat(r.DATA_VALUE); // 정렬돼 있어 마지막이 월말값
      }
      points = Object.keys(byMonth).sort().map(ym => ({ t: ym, v: byMonth[ym] }));
    } else {
      points = rows.map(r => ({ t: r.TIME, v: parseFloat(r.DATA_VALUE) }));
    }
    return points.slice(-13); // 최근 13포인트(전년 같은 달 비교용)
  }

  return {
    id: stat.id, name: stat.name, unit: stat.unit,
    value: latestValue, asOf: latest.TIME,
    prevValue, prevLabel,
    change: prevValue !== null ? +(latestValue - prevValue).toFixed(3) : null,
    series: buildSeries(),
  };
}

// ── 한국부동산원 R-ONE 조회 ──────────────────────────────────
async function fetchRebStat(stat){
  // 선택 파라미터(CLS_ID/ITM_ID/GRP_ID)는 통계표마다 체계가 달라 확신할 수 없으므로
  // 필수 파라미터만으로 최근 13개월치 전체를 받아온 뒤, "전국" 항목을 코드에서 걸러낸다.
  // 이 통계표는 지역·유형별로 행이 매우 많아 1페이지(1000건)로는 부족할 수 있어 여러 페이지를 이어 받는다.
  const end = new Date();
  const start = new Date(); start.setMonth(start.getMonth() - 13);
  const startStr = `${start.getFullYear()}${String(start.getMonth()+1).padStart(2,'0')}`;
  const endStr = `${end.getFullYear()}${String(end.getMonth()+1).padStart(2,'0')}`;

  const PAGE_SIZE = 1000;
  const MAX_PAGES = 10; // 최대 10,000건까지 확보
  let body = [];
  for (let pIndex = 1; pIndex <= MAX_PAGES; pIndex++) {
    const url = `https://www.reb.or.kr/r-one/openapi/SttsApiTblData.do?KEY=${REB_KEY}&Type=json&pIndex=${pIndex}&pSize=${PAGE_SIZE}&STATBL_ID=${stat.statblId}&DTACYCLE_CD=MM&START_WRTTIME=${startStr}&END_WRTTIME=${endStr}`;
    const res = await fetch(url);
    if(!res.ok) throw new Error(`REB HTTP ${res.status}`);
    const data = await res.json();
    const page = data?.SttsApiTblData?.[1]?.row;
    if (!page || page.length === 0) break; // 더 이상 데이터 없음
    body = body.concat(page);
    if (page.length < PAGE_SIZE) break; // 마지막 페이지
    await sleep(200);
  }
  if (body.length === 0) throw new Error('REB: 데이터 없음');
  console.log(`   (참고: ${stat.name} 총 ${body.length}건 수신)`);

  // "전국"이 포함된 항목만 필터링 (CLS_NM, ITM_NM, GRP_NM 중 어디에 있을지 몰라 모두 확인)
  const nationwide = body.filter(r =>
    (r.CLS_NM && r.CLS_NM.includes('전국')) ||
    (r.ITM_NM && r.ITM_NM.includes('전국')) ||
    (r.GRP_NM && r.GRP_NM.includes('전국'))
  );
  const rows = nationwide.length > 0 ? nationwide : body; // 전국 필터링 실패 시 전체 사용(디버깅용)
  if (nationwide.length === 0) {
    console.log(`   (참고: "전국" 필터 매칭 0건, 전체 ${body.length}건 중 첫 행 샘플: ${JSON.stringify(body[0]).slice(0,300)})`);
  } else {
    const months = [...new Set(nationwide.map(r => r.WRTTIME_IDTFR_ID))].sort();
    console.log(`   (참고: "전국" 매칭 ${nationwide.length}건, 확보된 월: ${months[0]}~${months[months.length-1]})`);
  }

  rows.sort((a,b) => (a.WRTTIME_IDTFR_ID||'').localeCompare(b.WRTTIME_IDTFR_ID||''));
  const latest = rows[rows.length - 1];
  const latestValue = parseFloat(latest.DTA_VAL);
  const latestTime = latest.WRTTIME_IDTFR_ID;

  function findByOffset(offsetMonths) {
    const [y, m] = [parseInt(latestTime.slice(0,4)), parseInt(latestTime.slice(4,6))];
    const target = new Date(y, m - 1 - offsetMonths, 1);
    const targetStr = `${target.getFullYear()}${String(target.getMonth()+1).padStart(2,'0')}`;
    const row = rows.find(r => r.WRTTIME_IDTFR_ID === targetStr);
    return row ? parseFloat(row.DTA_VAL) : null;
  }

  const prevMonth = findByOffset(1);
  const prevYear = findByOffset(12);

  // 그래프용 시계열: 최근 13개월(전년 같은 달 비교용)
  const series = rows.slice(-13).map(r => ({ t: r.WRTTIME_IDTFR_ID, v: +parseFloat(r.DTA_VAL).toFixed(3) }));

  return {
    id: stat.id, name: stat.name, unit: '',
    value: +latestValue.toFixed(3), asOf: latestTime,
    momChange: prevMonth !== null ? +(latestValue - prevMonth).toFixed(2) : null,
    momPct: prevMonth !== null ? +(((latestValue - prevMonth) / prevMonth) * 100).toFixed(2) : null,
    yoyChange: prevYear !== null ? +(latestValue - prevYear).toFixed(2) : null,
    yoyPct: prevYear !== null ? +(((latestValue - prevYear) / prevYear) * 100).toFixed(2) : null,
    series,
  };
}

// ── 통계청 KOSIS 조회 ────────────────────────────────────────
// config.filter로 전국·총계 행만 골라 최신값 + 비교값 + 시계열 계산
// 월별 수치 → 연초누계. 그 해 1월부터 빠진 달 없이 이어지는 달만 사용(중간이 비면 누계가 작게 나오므로 제외)
function toCumulative(rows){
  const byYm = {};
  for (const r of rows) {
    const v = parseFloat(r.DT);
    if (isNaN(v)) continue;
    if (byYm[r.PRD_DE] !== undefined && byYm[r.PRD_DE] !== v) throw new Error(`KOSIS: ${r.PRD_DE} 전국 값이 둘 이상`);
    byYm[r.PRD_DE] = v;
  }
  const out = [];
  for (const ym of Object.keys(byYm).sort()) {
    let sum = 0, ok = true;
    for (let m = 1; m <= +ym.slice(4,6); m++) {
      const v = byYm[ym.slice(0,4) + String(m).padStart(2,'0')];
      if (v === undefined) { ok = false; break; }
      sum += v;
    }
    if (ok) out.push({ PRD_DE: ym, DT: String(sum) });
  }
  if (out.length === 0) throw new Error('KOSIS: 누계로 환산할 월별 자료 부족');
  return out;
}
async function fetchKosisStat(stat){
  const [l1, l2, l3] = stat.objL || ['ALL','ALL','ALL'];
  const url = `https://kosis.kr/openapi/Param/statisticsParameterData.do?method=getList`
    + `&apiKey=${KOSIS_KEY}&itmId=${stat.itmId}+&objL1=${l1}&objL2=${l2}&objL3=${l3}`
    + `&objL4=&objL5=&objL6=&objL7=&objL8=&format=json&jsonVD=Y`
    + `&prdSe=M&newEstPrdCnt=${stat.prdCnt}&orgId=${stat.orgId}&tblId=${stat.tblId}`;
  const res = await fetch(url);
  if(!res.ok) throw new Error(`KOSIS HTTP ${res.status}`);
  const data = await res.json();
  if (data && data.err) throw new Error(`KOSIS err ${data.err}: ${data.errMsg || ''}`);
  if (!Array.isArray(data) || data.length === 0) throw new Error('KOSIS: 데이터 없음');

  // 전국·총계 행만 필터링 (config.filter 조건 전부 만족)
  // 공백 정규화(연속 공백→1칸, 앞뒤 제거): KOSIS가 "총  계"처럼 공백을 여러 칸 쓰는 경우 대응
  const normSpace = s => (s || '').replace(/\s+/g, ' ').trim();
  let nation = data.filter(row =>
    Object.keys(stat.filter).every(k => normSpace(row[k]) === normSpace(stat.filter[k]))
  );
  if (nation.length === 0) {
    console.log(`   (참고: ${stat.name} 필터 매칭 0건, 첫 행 샘플: ${JSON.stringify(data[0]).slice(0,300)})`);
    throw new Error('KOSIS: 전국 필터 매칭 없음');
  }

  if (stat.monthlyToCum) nation = toCumulative(nation);

  // 기간순 정렬 후 최신값
  nation.sort((a,b) => (a.PRD_DE||'').localeCompare(b.PRD_DE||''));
  const latest = nation[nation.length - 1];
  const latestValue = parseFloat(latest.DT);
  const latestTime = latest.PRD_DE;  // YYYYMM

  // 특정 기간(YYYYMM offset개월 전)의 값 찾기
  function valueAt(ym){
    const row = nation.find(r => r.PRD_DE === ym);
    return row ? parseFloat(row.DT) : null;
  }
  function ymOffset(ym, months){
    let y = parseInt(ym.slice(0,4)), m = parseInt(ym.slice(4,6));
    m -= months;
    while (m <= 0) { m += 12; y -= 1; }
    return `${y}${String(m).padStart(2,'0')}`;
  }

  const prevMonth = valueAt(ymOffset(latestTime, 1));
  const prevYear  = valueAt(ymOffset(latestTime, 12));  // 전년 동월

  // 시계열: 최근 13포인트 (그래프용)
  const series = nation.slice(-13).map(r => ({ t: r.PRD_DE, v: parseFloat(r.DT) }));

  return {
    id: stat.id, name: stat.name, unit: stat.unit,
    kind: stat.type,  // cumulative | snapshot
    value: latestValue, asOf: latestTime,
    momChange: prevMonth !== null ? +(latestValue - prevMonth).toFixed(0) : null,
    momPct:    prevMonth !== null ? +(((latestValue - prevMonth) / prevMonth) * 100).toFixed(1) : null,
    yoyChange: prevYear !== null ? +(latestValue - prevYear).toFixed(0) : null,
    yoyPct:    prevYear !== null ? +(((latestValue - prevYear) / prevYear) * 100).toFixed(1) : null,
    series,
  };
}

// ── 국토부 실거래가: 아파트 전월세 거래량 ─────────────────────
// 전국 256개 시군구의 월 거래건수(totalCount)를 합산. 계약 후 30일 내 신고라서 2개월 전 달까지를 확정치로 사용
// 코드표는 2026년 행정구역 개편 반영본(화성 4개 구, 인천 4개 구, 전남광주 12xxx). 실거래가 API는 과거 달도 새 코드로만 조회됨
// → 행정구역이 또 바뀌면 이 목록을 갱신해야 함 (0건 지역이 갑자기 늘면 로그에 표시하고 저장하지 않음)
const RENT_AREAS = [
  // 서울 25
  '11110','11140','11170','11200','11215','11230','11260','11290','11305','11320','11350','11380','11410','11440','11470','11500','11530','11545','11560','11590','11620','11650','11680','11710','11740',
  // 전남광주 27
  '12110','12130','12150','12170','12190','12210','12240','12270','12300','12330','12710','12720','12730','12740','12750','12760','12770','12780','12790','12800','12810','12820','12830','12840','12850','12860','12870',
  // 부산 16
  '26110','26140','26170','26200','26230','26260','26290','26320','26350','26380','26410','26440','26470','26500','26530','26710',
  // 대구 9
  '27110','27140','27170','27200','27230','27260','27290','27710','27720',
  // 인천 11
  '28125','28155','28177','28185','28200','28237','28245','28275','28290','28710','28720',
  // 대전 5
  '30110','30140','30170','30200','30230',
  // 울산 5
  '31110','31140','31170','31200','31710',
  // 세종 1
  '36110',
  // 경기 47
  '41111','41113','41115','41117','41131','41133','41135','41150','41171','41173','41192','41194','41196','41210','41220','41250','41271','41273','41281','41285','41287','41290','41310','41360','41370','41390','41410','41430','41450','41461','41463','41465','41480','41500','41550','41570','41591','41593','41595','41597','41610','41630','41650','41670','41800','41820','41830',
  // 충북 14
  '43111','43112','43113','43114','43130','43150','43720','43730','43740','43745','43750','43760','43770','43800',
  // 충남 16
  '44131','44133','44150','44180','44200','44210','44230','44250','44270','44710','44760','44770','44790','44800','44810','44825',
  // 경북 23
  '47111','47113','47130','47150','47170','47190','47210','47230','47250','47280','47290','47730','47750','47760','47770','47820','47830','47840','47850','47900','47920','47930','47940',
  // 경남 22
  '48121','48123','48125','48127','48129','48170','48220','48240','48250','48270','48310','48330','48720','48730','48740','48820','48840','48850','48860','48870','48880','48890',
  // 제주 2
  '50110','50130',
  // 강원 18
  '51110','51130','51150','51170','51190','51210','51230','51720','51730','51750','51760','51770','51780','51790','51800','51810','51820','51830',
  // 전북 15
  '52111','52113','52130','52140','52180','52190','52210','52710','52720','52730','52740','52750','52770','52790','52800',
];
const RENT_MAX_ZERO_AREAS = 15; // 평소 거래 0건인 군 지역은 몇 곳뿐 — 이보다 많으면 코드 변경·장애로 판단
async function rentCount(area, ym){
  const key = DATA_GO_KR_KEY.includes('%') ? DATA_GO_KR_KEY : encodeURIComponent(DATA_GO_KR_KEY);
  const url = `https://apis.data.go.kr/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent?serviceKey=${key}&LAWD_CD=${area}&DEAL_YMD=${ym}&pageNo=1&numOfRows=1`;
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const text = await res.text();
      const m = text.match(/<totalCount>\s*(\d+)\s*<\/totalCount>/) || text.match(/"totalCount"\s*:\s*"?(\d+)/);
      if (m) return parseInt(m[1], 10);
      const msg = text.match(/<returnAuthMsg>([^<]*)|<resultMsg>([^<]*)/);
      last = new Error(`국토부 HTTP ${res.status} ${(msg && (msg[1] || msg[2])) || ''}`.trim());
      if (res.status === 401 || res.status === 403 || /LIMITED_NUMBER|EXCEEDS/i.test(text)) { last.fatal = true; break; }
    } catch(e) { last = e; }
    await sleep(1000 * (i + 1));
  }
  throw last;
}
async function fetchRentVolume(){
  const now = new Date(Date.now() + 9*3600*1000);
  const ymAt = back => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)); return d.toISOString().slice(0,7).replace('-',''); };
  const months = []; for (let b = 14; b >= 2; b--) months.push(ymAt(b)); // 최근 13개월
  // 이미 모아둔 과거 월은 재사용하고 최근 2개월만 다시 집계 (첫 실행만 13개월 전체)
  // 월별로 임시 저장해 두어, 첫 실행이 중간에 끊겨도 다음 실행 때 이어서 집계
  const cache = (await sbGetMarket('market:_rent_months_kr')) || {};
  const series = [];
  for (const ym of months) {
    if (cache[ym] !== undefined && ym < months[months.length-2]) { series.push({ t:ym, v:cache[ym] }); continue; }
    let sum = 0; const zero = [];
    for (let i = 0; i < RENT_AREAS.length; i += 8) { // 8개씩 동시 호출
      const areas = RENT_AREAS.slice(i, i+8);
      const part = await Promise.all(areas.map(a => rentCount(a, ym)));
      part.forEach((v,k) => { sum += v; if (v === 0) zero.push(areas[k]); });
      await sleep(50);
    }
    if (zero.length > RENT_MAX_ZERO_AREAS) throw new Error(`국토부: ${ym} 거래 0건 지역이 ${zero.length}곳 — 지역코드 변경 의심, 저장 안 함 (${zero.slice(0,10).join(',')}…)`);
    console.log(`\n   (${ym}: ${sum.toLocaleString()}건, 0건 지역 ${zero.length}곳${zero.length ? ' '+zero.join(',') : ''})`);
    series.push({ t:ym, v:sum });
    cache[ym] = sum;
    await saveToSupabase('market:_rent_months_kr', cache);
  }
  const last = series[series.length-1], pm = series[series.length-2], py = series[0];
  if (!last.v) throw new Error('국토부: 거래량 0건(응답 확인 필요)');
  const pct = b => b && b.v ? +(((last.v - b.v) / b.v) * 100).toFixed(1) : null;
  return { id:'rent_volume_kr', name:'아파트 전월세 거래량(전국)', unit:'건', kind:'snapshot',
    value:last.v, asOf:last.t, momChange:last.v-pm.v, momPct:pct(pm), yoyChange:last.v-py.v, yoyPct:pct(py), series };
}

// ── Supabase 저장 ────────────────────────────────────────────
async function saveToSupabase(id, payload){
  const res = await fetch(`${SUPABASE_URL}/rest/v1/market_stats`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Prefer': 'resolution=merge-duplicates',
    },
    body: JSON.stringify({ id, payload: JSON.stringify(payload) }),
  });
  if(!res.ok) throw new Error('Supabase: ' + await res.text());
}

// ── 주간 스냅샷(누적 보관) ───────────────────────────────────
// 최신본(market:id)은 덮어쓰고, 날짜 키(market:id@YYYY-MM-DD)로도 저장. 날짜 목록은 market:_snapshots
function kstDate(d){ return new Date(new Date(d).getTime() + 9*3600*1000).toISOString().slice(0,10); }
const RUN_DATE = kstDate(Date.now());
const snapDates = new Set();

async function sbGetMarket(id){
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/market_stats?id=eq.${encodeURIComponent(id)}&select=payload`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    if (!res.ok) return null;
    const rows = await res.json();
    const p = rows[0]?.payload;
    if (p === null || p === undefined) return null;
    return typeof p === 'string' ? JSON.parse(p) : p;
  } catch(e){ return null; }
}

// 최신본 저장 + 스냅샷 저장 (덮어쓰기 전 지난 값도 날짜 키로 보존)
async function saveWithSnapshot(id, payload){
  const prev = await sbGetMarket('market:' + id);
  if (prev?.updatedAt) {
    const d = kstDate(prev.updatedAt);
    if (d !== RUN_DATE) {
      try { await saveToSupabase(`market:${id}@${d}`, prev); snapDates.add(d); } catch(e){}
    }
  }
  await saveToSupabase('market:' + id, payload);
  await saveToSupabase(`market:${id}@${RUN_DATE}`, payload);
  snapDates.add(RUN_DATE);
}

async function updateSnapshotIndex(){
  if (snapDates.size === 0) return;
  const existing = await sbGetMarket('market:_snapshots');
  const all = new Set(Array.isArray(existing) ? existing : []);
  snapDates.forEach(d => all.add(d));
  await saveToSupabase('market:_snapshots', [...all].sort());
}

// ── 메인 실행 ────────────────────────────────────────────────
(async () => {
  console.log(`\n📊 시장 통계 수집 시작 — ${new Date().toLocaleString('ko-KR')}\n`);
  let ok = 0, fail = 0;
  const updatedAt = new Date().toISOString();

  for (const stat of ECOS_STATS) {
    try {
      process.stdout.write(`[한국은행] ${stat.name}...`);
      const result = await fetchEcosStat(stat);
      await saveWithSnapshot(stat.id, { ...result, source:'ecos', updatedAt });
      console.log(` ✅ ${result.value}${result.unit} (${result.asOf})`);
      ok++;
    } catch(e) {
      console.log(` ❌ ${e.message.slice(0,200)}`);
      fail++;
    }
    await sleep(500);
  }

  for (const stat of REB_STATS) {
    try {
      process.stdout.write(`[부동산원] ${stat.name}...`);
      const result = await fetchRebStat(stat);
      await saveWithSnapshot(stat.id, { ...result, source:'reb', updatedAt });
      console.log(` ✅ ${result.value} (${result.asOf})`);
      ok++;
    } catch(e) {
      console.log(` ❌ ${e.message.slice(0,200)}`);
      fail++;
    }
    await sleep(500);
  }

  for (const stat of KOSIS_STATS) {
    try {
      process.stdout.write(`[KOSIS] ${stat.name}...`);
      const result = await fetchKosisStat(stat);
      await saveWithSnapshot(stat.id, { ...result, source:'kosis', updatedAt });
      console.log(` ✅ ${result.value}${result.unit} (${result.asOf})`);
      ok++;
    } catch(e) {
      console.log(` ❌ ${e.message.slice(0,200)}`);
      fail++;
    }
    await sleep(500);
  }

  if (DATA_GO_KR_KEY) {
    try {
      process.stdout.write('[국토부] 아파트 전월세 거래량...');
      const result = await fetchRentVolume();
      await saveWithSnapshot('rent_volume_kr', { ...result, source:'molit', updatedAt });
      console.log(` ✅ ${result.value.toLocaleString()}${result.unit} (${result.asOf})`);
      ok++;
    } catch(e) {
      console.log(` ❌ ${e.message.slice(0,200)}`);
      fail++;
    }
  } else {
    console.log('[국토부] 아파트 전월세 거래량: DATA_GO_KR_KEY 없음 → 건너뜀');
  }

  try { await updateSnapshotIndex(); } catch(e){ console.log(`스냅샷 목록 갱신 실패: ${e.message.slice(0,200)}`); }
  console.log(`\n완료 — 성공 ${ok}, 실패 ${fail}`);
  if (fail > 0 && ok === 0) process.exit(1);
})();
