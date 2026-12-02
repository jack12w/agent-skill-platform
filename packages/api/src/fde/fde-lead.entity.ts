import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

/**
 * AI FDE 预约线索。
 *
 * 与 orders 完全解耦：服务类合同走对公，不进支付/权益体系。
 * 表结构与迁移 0048_fde_leads.sql 严格对应，synchronize:false，缺列必须先跑迁移。
 */
@Entity('fde_leads')
export class FdeLead {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // 可空：表单允许匿名提交
  @Column({ type: 'uuid', nullable: true })
  user_id: string | null;

  @Column({ length: 100 })
  name: string;

  @Column({ length: 200 })
  contact: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  company: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  industry: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  team_size: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  revenue: string | null;

  @Column({ type: 'text', nullable: true })
  pain_points: string | null;

  // diagnose / l1 / l2 / l3 / unknown
  @Column({ type: 'varchar', length: 20, nullable: true })
  interested_tier: string | null;

  @Column({ type: 'varchar', length: 50, default: 'ai-fde' })
  source: string;

  @Column({ type: 'jsonb', nullable: true })
  course_progress: Record<string, number> | null;

  // new / contacted / diagnosed / quoted / won / lost / invalid
  @Column({ type: 'varchar', length: 20, default: 'new' })
  status: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  invalid_reason: string | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  contacted_at: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at: Date;
}
