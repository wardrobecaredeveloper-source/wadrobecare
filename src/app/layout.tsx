import type { Metadata } from "next";
import { Inter, Playfair_Display } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as SonnerToaster } from "@/components/ui/sonner";
import { Providers } from "@/components/providers";
import { ChatWidget } from "@/components/chat/chat-widget";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  display: "swap",
});

const playfair = Playfair_Display({
  variable: "--font-playfair",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: "Wardrobecare Clothing — Distinguished Men's Fashion",
    template: "%s · Wardrobecare Clothing",
  },
  description:
    "Wardrobecare Clothing is your #1 personal shopper for distinguished men's fashion. Curated shirts, polos, trousers, footwear, accessories, fragrance and essentials — delivered across Nigeria.",
  keywords: [
    "Wardrobecare",
    "Wardrobecare Clothing",
    "men's fashion Nigeria",
    "distinguished menswear Lagos",
    "men's shirts",
    "polos",
    "trousers",
    "footwear",
    "fragrance",
    "personal shopper Nigeria",
  ],
  authors: [{ name: "Wardrobecare Clothing" }],
  creator: "Wardrobecare Clothing",
  metadataBase: new URL("https://wardrobecare.com.ng"),
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    locale: "en_NG",
    url: "https://wardrobecare.com.ng",
    siteName: "Wardrobecare Clothing",
    title: "Wardrobecare Clothing — Distinguished Men's Fashion",
    description:
      "Your #1 personal shopper for distinguished men's fashion. Curated menswear, delivered across Nigeria.",
  },
  twitter: {
    card: "summary_large_image",
    title: "Wardrobecare Clothing",
    description:
      "Distinguished men's fashion, curated for everyday confidence.",
  },
  robots: {
    index: true,
    follow: true,
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/*
         * Buffer polyfill — MUST run before any ES module scripts.
         * The jose JWT library (used by next-auth) calls Buffer.isEncoding /
         * Buffer.from at module-evaluation time. ES modules are deferred,
         * but a plain <script> in <head> executes synchronously during
         * HTML parsing, so this is guaranteed to run first.
         * The vite-plugin-node-polyfills includes a full Buffer module
         * in the bundle, but with vinext it doesn't inject the global
         * assignment at the right time — this inline script bridges that gap.
         */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){if(typeof globalThis.Buffer!=="undefined")return;function toB64url(e){return btoa(e).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")}function fromB64url(e){e=e.replace(/-/g,"+").replace(/_/g,"/");while(e.length%4)e+="=";return atob(e)}function encUtf8(e){return unescape(encodeURIComponent(e))}function decUtf8(e){return decodeURIComponent(escape(e))}function Buffer(arr){if(!(this instanceof Buffer))return new Buffer(arr);this._a=arr instanceof Uint8Array?arr:new Uint8Array(arr||0)}Buffer.isEncoding=function(e){return["hex","utf8","utf-8","ascii","latin1","binary","base64","base64url","ucs2","ucs-2","utf16le","utf-16le"].indexOf(e)!==-1};Buffer.from=function(data,enc){if(typeof data==="string"){if(enc==="base64")return new Buffer(Uint8Array.from(atob(data),function(c){return c.charCodeAt(0)}));if(enc==="base64url")return new Buffer(Uint8Array.from(fromB64url(data),function(c){return c.charCodeAt(0)}));if(enc==="hex"){var a=new Uint8Array(data.length/2);for(var i=0;i<a.length;i++)a[i]=parseInt(data.substr(i*2,2),16);return new Buffer(a)}var s=encUtf8(data);return new Buffer(Uint8Array.from(s,function(c){return c.charCodeAt(0)}))}if(data instanceof ArrayBuffer)return new Buffer(new Uint8Array(data));if(data instanceof Uint8Array)return new Buffer(data);if(Array.isArray(data))return new Buffer(Uint8Array.from(data));return new Buffer(new Uint8Array(0))};Buffer.alloc=function(n){return new Buffer(new Uint8Array(n))};Buffer.allocUnsafe=function(n){return new Buffer(new Uint8Array(n))};Buffer.concat=function(list){var t=0;for(var i=0;i<list.length;i++)t+=list[i].length;var r=new Uint8Array(t);var o=0;for(var i=0;i<list.length;i++){r.set(list[i]._a||list[i],o);o+=list[i].length}return new Buffer(r)};Buffer.prototype={get length(){return this._a.length},toString:function(enc){if(enc==="base64")return btoa(String.fromCharCode.apply(null,this._a));if(enc==="base64url")return toB64url(String.fromCharCode.apply(null,this._a));if(enc==="hex"){var s="";for(var i=0;i<this._a.length;i++)s+=(this._a[i]<16?"0":"")+this._a[i].toString(16);return s}if(enc==="utf8"||enc==="utf-8"||enc===undefined)return decUtf8(String.fromCharCode.apply(null,this._a));if(enc==="ascii"||enc==="latin1"||enc==="binary")return String.fromCharCode.apply(null,this._a);return String.fromCharCode.apply(null,this._a)},slice:function(s,e){return new Buffer(this._a.slice(s,e))},equals:function(b){return this._a.length===b._a.length&&this._a.every(function(v,i){return v===b._a[i]})}};globalThis.Buffer=Buffer;})();`,
          }}
        />
      </head>
      <body
        className={`${inter.variable} ${playfair.variable} font-body antialiased bg-background text-foreground`}
      >
        <Providers>
          {children}
          <ChatWidget />
        </Providers>
        <Toaster />
        <SonnerToaster position="top-center" />
        <Analytics />
        <SpeedInsights />
      </body>
      <Script
        id="google-analytics"
        strategy="afterInteractive"
        src="https://www.googletagmanager.com/gtag/js?id=G-7QYEV2CGE4"
      />
      <Script id="google-analytics-config" strategy="afterInteractive">
        {`
          window.dataLayer = window.dataLayer || [];
          function gtag(){dataLayer.push(arguments);}
          gtag('js', new Date());
          gtag('config', 'G-7QYEV2CGE4');
        `}
      </Script>
    </html>
  );
}
