/**
 * Минимальный MCP-сервер (Streamable HTTP, stateless) на /mcp.
 *
 * claude.ai шлёт JSON-RPC 2.0 сообщения POST-запросами; отвечаем обычным
 * application/json (SSE-стрим для read-only инструментов не нужен, GET → 405).
 * Авторизацию уже проверил OAuthProvider — токены Google лежат в ctx.props.
 */
import { Sheets } from './sheets';
import { TOOLS, callTool } from "./tools";
import { configured, owner, stateCall } from './security';

const SYNC_TOOL = {
  name:'sync_sheets',
  description:'Синхронизировать активность/сон в Sheets за максимум 7 дней. process_commands=true отправляет только строки Commands с approved=TRUE. ACCEPTED требует проверки результата Google; неизвестные результаты не повторять.',
  inputSchema:{type:'object',properties:{start_date:{type:'string'},end_date:{type:'string'},process_commands:{type:'boolean'}},required:['start_date','end_date'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}
};
const MEAL_TOOL = {...TOOLS.find(t=>t.name==='log_food')!,name:'record_meal',
  description:'Сохранить сообщённый пользователем приём пищи в лист Питание и отправить в Fitbit. Передай фактическую дату и время с часовым поясом, название, тип, ккал и известные БЖУ. При повторе используй идентичные данные. ACCEPTED означает, что результат ещё не подтверждён.',
  inputSchema:{...TOOLS.find(t=>t.name==='log_food')!.inputSchema,required:['datetime','name','meal_type','calories_kcal'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}};
const archiveTabs = ['Статистика архива','Неделя 30.11–06.12','Измерения архива','Сон архива','Тренировки архива','Питание','Состав экспорта','Зоны и периоды','Стресс','Итоги недели 30.11–06.12'];
const ARCHIVE_TOOL = {
  name:'get_archive_rows',description:'Читать импортированную историю Takeout или дневник питания из личной таблицы. Первая строка данных имеет номер 2. next_row используется для продолжения.',
  inputSchema:{type:'object',properties:{sheet:{type:'string',enum:archiveTabs},start_row:{type:'integer',minimum:2},limit:{type:'integer',minimum:1,maximum:100}},required:['sheet'],additionalProperties:false},
  annotations:{readOnlyHint:true}
};
async function archiveRows(env:any, props:any, args:any) {
  const start=args.start_row ?? 2, limit=args.limit ?? 50;
  if (!archiveTabs.includes(args.sheet) || !Number.isSafeInteger(start) || start<2 || start>1000000 ||
      !Number.isInteger(limit) || limit<1 || limit>100) throw new Error('INVALID_ARCHIVE_QUERY');
  const sheets=new Sheets(env,props);
  await sheets.init();
  const header=(await sheets.read(args.sheet,'A1:P1'))[0];
  const items=await sheets.read(args.sheet,'A'+start+':P'+(start+limit));
  return {sheet:args.sheet,header,rows:items.slice(0,limit),next_row:items.length>limit?start+limit:null};
}
const PUBLIC_TOOLS = [...TOOLS.filter(t=>t.name.startsWith('get_')).map(t=>({...t,annotations:{readOnlyHint:true}})),SYNC_TOOL,MEAL_TOOL,ARCHIVE_TOOL];

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_VERSION = "2025-06-18";

const SERVER_INFO = { name: "fitbit-air-google-health", version: "2.2.1" };

const INSTRUCTIONS =
  "Данные браслета Fitbit Air из Google Health API: чтение (активность, сон, пульс, SpO2, HRV, " +
  "температура кожи, AFib-уведомления и др.) и ручные логи (вес, еда, вода, тренировки, " +
  "настроение, симптомы). Даты — YYYY-MM-DD в локальном времени пользователя; в log_*-инструментах " +
  "передавай datetime в ISO 8601 с часовым поясом пользователя. Для вопроса «как прошёл день» " +
  "начинай с get_daily_summary; для трендов — get_activity/get_sleep за период. " +
  "Прямая запись и удаление отключены. Для веса, процента жира и воды используй очередь Commands в Sheets и sync_sheets; для еды используй record_meal.";

function rpcResult(id: any, result: any) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: any, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleMessage(msg: any, env: any, props: any): Promise<any | undefined> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return rpcError(msg?.id ?? null, -32600, "Invalid Request");
  }

  if (msg.method === "initialize") {
    const requested = msg.params?.protocolVersion;
    return rpcResult(msg.id, {
      protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    });
  }

  // Уведомления (нет id) — принимаем и молчим.
  if (msg.id === undefined || msg.id === null) return undefined;

  switch (msg.method) {
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: PUBLIC_TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      try {
        if (!PUBLIC_TOOLS.some(t=>t.name===name)) throw new Error('UNSUPPORTED_TOOL');
        const args=msg.params?.arguments || {};
        const result = name==='sync_sheets'
          ? await stateCall(env,'owner:' + props.sub,'/sync',{...args,props})
          : name==='get_archive_rows' ? await archiveRows(env,props,args)
          : name==='record_meal' ? await stateCall(env,'owner:' + props.sub,'/meal',{meal:args,props})
          : await callTool(name,args,env,props);
        return rpcResult(msg.id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 1) }],
        });
      } catch (e: any) {
        return rpcResult(msg.id, {
          content: [{ type: "text", text: 'Запрос не выполнен. Проверьте подключение и безопасный статус Sync_Log.' }],
          isError: true,
        });
      }
    }
    case "resources/list":
      return rpcResult(msg.id, { resources: [] });
    case "resources/templates/list":
      return rpcResult(msg.id, { resourceTemplates: [] });
    case "prompts/list":
      return rpcResult(msg.id, { prompts: [] });
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export const mcpHandler = {
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    try { configured(env); owner(env,ctx.props); }
    catch { return new Response('Protected setup required',{status:403}); }
    const origin=request.headers.get('origin');
    const allowed=JSON.parse(env.ALLOWED_REDIRECT_URIS || '[]').map((u:string)=>new URL(u).origin);
    if (origin && !allowed.includes(origin)) return new Response('Origin denied',{status:403});
    const bytes=await request.clone().arrayBuffer();
    if (bytes.byteLength>65536) return new Response('Request too large',{status:413});
    if (request.method === "DELETE") return new Response(null, { status: 200 });
    if (request.method !== "POST") {
      return new Response("Method Not Allowed: этот сервер принимает только POST", { status: 405 });
    }

    let payload: any;
    try {
      payload = await request.json();
    } catch {
      return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
    }

    const props = ctx.props;
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses = (
      await Promise.all(messages.map((m) => handleMessage(m, env, props)))
    ).filter((r) => r !== undefined);

    if (responses.length === 0) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(payload) ? responses : responses[0]);
  },
};

