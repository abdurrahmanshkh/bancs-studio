import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { FileCode2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export function Action({ icon: Icon, children, title, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: LucideIcon; children?: ReactNode;
}) {
  return <button className={`action ${className}`} type="button" title={title} aria-label={children ? undefined : title} {...props}>
    {Icon && <Icon size={15} strokeWidth={1.8} />}{children}</button>;
}

export function Empty({ title, children, icon: Icon = FileCode2 }: { title: string; children?: ReactNode; icon?: LucideIcon }) {
  return <div className="empty"><Icon size={25} strokeWidth={1.45} /><strong>{title}</strong>{children && <div>{children}</div>}</div>;
}
