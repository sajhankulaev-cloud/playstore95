// Local vector artwork for the carousel, shop and checkout.
function ps95Art(region, amount, date) {
  const [country, currency, example] = ({
    TR:['Турция','TL',1000], PL:['Польша','PLN',100],
    IN:['Индия','INR',1000], US:['США','USD',50], UA:['Украина','UAH',0]
  })[region] || ['PSN','',0];
  const value = Number(amount || example).toLocaleString('ru-RU')+' '+currency;
  const flag = ({
    TR:'<rect width="90" height="60" fill="#ed1635"/><circle cx="33" cy="30" r="17"/><circle cx="38" cy="30" r="14" fill="#ed1635"/><path d="M48 30l16 -6 -10 14v-16l10 14Z"/>',
    PL:'<rect width="90" height="60"/><rect y="30" width="90" height="30" fill="#dc1642"/>',
    IN:'<rect width="90" height="60"/><path stroke="#f93" stroke-width="20" d="M0 10H90"/><path stroke="#138808" stroke-width="20" d="M0 50H90"/><circle cx="45" cy="30" r="9" stroke="#003580"/>'+Array.from({length:24},(_,i)=>'<path stroke="#003580" stroke-width=".6" transform="rotate('+i*15+' 45 30)" d="M45 30v9"/>').join(''),
    US:'<rect width="90" height="60"/>'+Array.from({length:7},(_,i)=>'<rect y="'+i*120/13+'" width="90" height="4.62" fill="#c32943"/>').join('')+'<rect width="39" height="32.4" fill="#233e7c"/>'+Array.from({length:50},(_,i)=>'<circle cx="'+(3+i%11*3.3)+'" cy="'+(3+Math.floor(i/11)*6.5+(i%11%2)*3.25)+'" r=".95"/>').join(''),
    UA:'<rect width="90" height="60" fill="#ffd700"/><rect width="90" height="30" fill="#0057b7"/>'
  })[region] || '';
  const brand='<text font-size="42" font-weight="900" letter-spacing="-2">PS<tspan fill="#ff6919">95</tspan></text>';
  const waves=Array.from({length:36},(_,i)=>'<path d="M-40 '+(350+i*9)+'Q230 '+(590+i*6)+' 450 '+(340+i*6)+'T900 '+(135+i*8)+'"/>').join('');
  const card=`<rect width="520" height="320" rx="30" fill="url(#steel)" stroke="#fff" stroke-opacity=".35" stroke-width="2"/>
  <g clip-path="url(#card)"><path fill="url(#fire)" d="M160 340Q390 290 520 20V350Z"/><path fill="#090909" opacity=".35" d="M285 330L540 115V330Z"/>
  <g transform="translate(32 62)">${brand}</g><g transform="translate(410 28) scale(.87)" clip-path="url(#flag)">${flag}</g>
  <text x="30" y="196" font-size="${value.length>9?65:78}" font-weight="900" letter-spacing="-3">${value}</text>
  <text x="34" y="278" font-size="25" letter-spacing="3">PSN · ${country.toUpperCase()}</text></g>`;
  const sale=date && /^\d{4}-\d\d-\d\d$/.test(date);
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="720" height="720" viewBox="0 0 720 720" fill="white" font-family="Arial, sans-serif" font-weight="bold">
  <defs><linearGradient id="fire" x2="1" y2=".5"><stop stop-color="#ff9412"/><stop offset="1" stop-color="#ff253d"/></linearGradient>
  <linearGradient id="steel" x2=".7" y2="1"><stop stop-color="#51525b"/><stop offset=".45" stop-color="#26262b"/><stop offset="1" stop-color="#0e0e10"/></linearGradient>
  <radialGradient id="bg" cx=".9" cy=".65" r=".86"><stop stop-color="#b72e14"/><stop offset=".59" stop-color="#281816"/><stop offset="1" stop-color="#121215"/></radialGradient>
  <clipPath id="flag"><rect width="90" height="60" rx="9"/></clipPath><clipPath id="card"><rect width="520" height="320" rx="30"/></clipPath></defs>
  <rect width="720" height="720" fill="url(#bg)"/><g fill="none" stroke="url(#fire)" opacity=".47" stroke-width="2">${waves}</g>
  <g transform="translate(48 75)">${brand}</g><g transform="translate(596 34) scale(.83)" clip-path="url(#flag)">${flag}</g>
  ${sale?`<text x="39" y="247" font-size="130" letter-spacing="-7">СКИДКИ</text><text x="48" y="333" font-size="64">до ${date.slice(8)}.${date.slice(5,7)}</text><text x="370" y="650" font-size="345" fill="url(#fire)" transform="rotate(-12 480 510)">%</text>`:
  amount?`<text x="47" y="177" font-size="46">Карта пополнения</text><g transform="translate(46 238) scale(1.205)">${card}</g>`:
  `<text x="43" y="182" font-size="84" letter-spacing="-4">КАРТЫ</text><text x="44" y="258" font-size="70" fill="url(#fire)" letter-spacing="-3">ПОПОЛНЕНИЯ</text>
  <g transform="translate(264 291) rotate(12) scale(.86)" opacity=".79">${card}</g><g transform="translate(53 364) rotate(-8) scale(.94)">${card}</g>`}
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
}
