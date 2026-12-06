// Spanish first (it's a Málaga meetup), English for visitors. Pick with --lang, `awsugm config lang en`, or $LANG.
const ES = {
  tagline: "La comunidad AWS de Málaga, desde tu terminal",
  next: "Próximo meetup", latest: "Último meetup", none: "No hay meetups anunciados ahora mismo. ¡Pronto más!",
  going: (n) => `${n} apuntados`, where: "Dónde", when: "Cuándo", online: "Online", more: "Más info",
  upcoming: "Próximos", past: "Anteriores", noEvents: "No hay eventos.",
  members: "miembros", meetups: "meetups", attendees: "asistentes", updated: "actualizado",
  results: (n, q) => `${n} resultado${n === 1 ? "" : "s"} para "${q}"`, noResults: (q) => `Nada encontrado para "${q}".`,
  hintHome: "Prueba: awsugm events · awsugm search <tema> · awsugm join <CÓDIGO> · awsugm help",
  joined: (t) => `Dentro de "${t}"`, liveHint: "Ahora puedes: awsugm ask \"tu pregunta\" · awsugm questions · awsugm raffle",
  noLive: "No estás en ninguna sesión. Usa: awsugm join <CÓDIGO> (el código está en la pantalla)",
  open: "abierta", closed: "cerrada", until: "hasta", checkins: "check-ins", raffle: "sorteo", questions: "preguntas", winners: "Ganadores",
  asked: "Pregunta enviada. Que voten los demás con: awsugm vote <id>", noQuestions: "Aún no hay preguntas. ¡Sé la primera persona!",
  voted: (n) => `Voto registrado (${n} en total)`, alreadyVoted: (n) => `Ya habías votado esta (${n} en total)`,
  raffleIn: "Estás en el sorteo. ¡Suerte! 🍀", raffleAlready: "Ya estabas en el sorteo.", needName: "¿Cómo te llamamos si ganas? Usa --name \"Tu nombre\"",
  proposeIntro: "¿Quieres dar una charla? Cuéntanos la idea (Ctrl+C para salir).",
  pTitle: "Título", pAbstract: "Resumen (una línea vale)", pName: "Tu nombre", pContact: "Contacto (email, LinkedIn o @)", pFormat: "Formato [talk/lightning/workshop]", pLang: "Idioma [es/en]",
  proposed: "¡Recibido! Los organizadores te contactarán. Gracias 🙌",
  watching: "Actualizando cada 5 s · Ctrl+C para salir", ambiguous: "Ese id coincide con varias preguntas, usa más caracteres", noSuchQuestion: "No hay ninguna pregunta con ese id",
  tokenSaved: "Token de organizador guardado.", needToken: "Necesitas el token de organizador: awsugm admin token <TOKEN>",
  started: (code) => `Sesión en directo creada. Código para la pantalla: ${code}`, closedOk: "Sesión cerrada.", drawn: "Ganadores", nobodyLeft: "No queda nadie en el sorteo.",
  hidden: "Pregunta oculta.", shown: "Pregunta visible de nuevo.", noProposals: "No hay propuestas todavía.",
  network: (u) => `No puedo conectar con la API (${u}). ¿Tienes internet?`, configSet: (k, v) => `${k} = ${v}`,
};
const EN = {
  tagline: "The Málaga AWS community, from your terminal",
  next: "Next meetup", latest: "Latest meetup", none: "No meetups announced right now. More soon!",
  going: (n) => `${n} going`, where: "Where", when: "When", online: "Online", more: "More info",
  upcoming: "Upcoming", past: "Past", noEvents: "No events.",
  members: "members", meetups: "meetups", attendees: "attendees", updated: "updated",
  results: (n, q) => `${n} result${n === 1 ? "" : "s"} for "${q}"`, noResults: (q) => `Nothing found for "${q}".`,
  hintHome: "Try: awsugm events · awsugm search <topic> · awsugm join <CODE> · awsugm help",
  joined: (t) => `You're in "${t}"`, liveHint: "Now you can: awsugm ask \"your question\" · awsugm questions · awsugm raffle",
  noLive: "You're not in a live session. Use: awsugm join <CODE> (it's on the screen)",
  open: "open", closed: "closed", until: "until", checkins: "check-ins", raffle: "raffle", questions: "questions", winners: "Winners",
  asked: "Question sent. Others can upvote it with: awsugm vote <id>", noQuestions: "No questions yet. Be the first!",
  voted: (n) => `Vote counted (${n} total)`, alreadyVoted: (n) => `You had already voted for this one (${n} total)`,
  raffleIn: "You're in the raffle. Good luck! 🍀", raffleAlready: "You were already in the raffle.", needName: "What should we call you if you win? Use --name \"Your name\"",
  proposeIntro: "Want to give a talk? Tell us the idea (Ctrl+C to quit).",
  pTitle: "Title", pAbstract: "Abstract (one line is fine)", pName: "Your name", pContact: "Contact (email, LinkedIn or @handle)", pFormat: "Format [talk/lightning/workshop]", pLang: "Language [es/en]",
  proposed: "Received! The organisers will get in touch. Thanks 🙌",
  watching: "Refreshing every 5 s · Ctrl+C to quit", ambiguous: "That id matches several questions, use more characters", noSuchQuestion: "No question with that id",
  tokenSaved: "Organiser token saved.", needToken: "You need the organiser token: awsugm admin token <TOKEN>",
  started: (code) => `Live session created. Code for the screen: ${code}`, closedOk: "Session closed.", drawn: "Winners", nobodyLeft: "Nobody left in the raffle.",
  hidden: "Question hidden.", shown: "Question visible again.", noProposals: "No proposals yet.",
  network: (u) => `Can't reach the API (${u}). Are you online?`, configSet: (k, v) => `${k} = ${v}`,
};

export const pickLang = (flag, cfg) => {
  const l = flag ?? cfg ?? ((process.env.LC_ALL || process.env.LANG || "es").toLowerCase().startsWith("en") ? "en" : "es");
  return l === "en" ? "en" : "es";
};
export const strings = (lang) => (lang === "en" ? EN : ES);

export function formatDate(iso, lang) {
  if (!iso) return "";
  return new Intl.DateTimeFormat(lang === "en" ? "en-GB" : "es-ES", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" }).format(new Date(iso));
}
