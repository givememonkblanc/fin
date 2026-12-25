import { choice, integer, objectInput, text, when, whenMissing } from "./contract";

const slot = text("YYYY-MM-DD HH:mm KST", "^\\d{4}-\\d{2}-\\d{2} (?:[01]\\d|2[0-3]):[0-5]\\d KST$");
const phoneNumber = text("7 to 15 digits, optional +, spaces or hyphens", "^\\+?\\d(?:[ -]*\\d){6,14}$");
const url = text("HTTP(S) URL", "^[Hh][Tt][Tt][Pp][Ss]?://[^\\s]+$");
const partySize = integer(1,Number.MAX_SAFE_INTEGER);
const coordinate = integer(0,2147483647);
const delta = integer(-2147483648,2147483647);
const inquiry = ["slot","partySize","seating"];
const booking = ["watcherId","venue","partySize"];

export const deviceCommand = {anyOf:[
  objectInput({type:choice("screenshot")}),
  objectInput({type:choice("click"),x:coordinate,y:coordinate,button:choice("left","right","middle")},["type","x","y"]),
  objectInput({type:choice("type_text"),text:text()}),
  objectInput({type:choice("key_press"),key:text()}),
  objectInput({type:choice("scroll"),delta_y:delta}),
  objectInput({type:choice("shell"),command:text(),timeout_secs:integer(1,Number.MAX_SAFE_INTEGER)}),
]};

export const inputs = {
  place_search:objectInput(),
  lookup:objectInput(),
  clarify:objectInput({field:choice("partySize","venue","peerId","date","slot","preference","url","targetValue","intervalSec")}),
  memory_search:objectInput({query:text()}),
  memory_save:objectInput({fact:text()}),
  browser_open:objectInput({url}),
  browser_click:objectInput({x:coordinate,y:coordinate}),
  browser_type:objectInput({text:text(),submit:{type:"boolean"}},["text"]),
  browser_snapshot:objectInput(),
  browser_scroll:objectInput({deltaY:delta}),
  watcher_add:objectInput({
    url, name:text(), kind:choice("keyword_absent","keyword_present","price_below","text_change"),
    targetValue:{type:"string",description:"Exact keyword or price. Omit for text_change."},
    intervalSec:integer(15,86400),forBooking:{type:"boolean"},
  },["url","kind"],{allOf:[when("kind",["targetValue"],"keyword_absent","keyword_present","price_below")]}),
  device_list:objectInput(),
  device_action:objectInput({nodeId:text("ID returned by device_list"),command:deviceCommand}),
  phone_call:objectInput({
    calleeName:text("Exact recipient name. For a store, copy lookup venue here."),phoneNumber,goal:text("Purpose for a general call"),slot,partySize,
    seating:text("Exact seating phrase from the current request"),
  },["calleeName","phoneNumber"],{
    allOf:[whenMissing("goal",inquiry), ...inquiry.map(k=>when(k,inquiry))],
  }),
  booking_call:objectInput({sessionId:text("Confirmed meeting ID"),phoneNumber},["sessionId"]),
  a2a_schedule:objectInput({
    candidate:choice("current"),
    peerId:text("Exact ID from lookup"),peerName:text("Registered name if ID is unknown"),topic:text(),slot,
    watcherId:text("ID returned by watcher_add for this booking"),venue:text(),phoneNumber,partySize,
  },[],{
    allOf:[whenMissing("candidate",["slot"]),
      {if:{not:{anyOf:[{required:["candidate"]},{required:["peerId"]}]}},then:{required:["peerName"]}},
      ...[...booking,"phoneNumber"].map(k=>when(k,booking))],
  }),
  wait_for_approval:objectInput({approvalId:text()}),
  request_approval:objectInput({
    category:choice("payment","booking","takeover","external_send"),title:text(),summary:text(),
  },["title","summary"]),
};
